// Transport only: the wallet and billing policy are part of the signed
// Official Actions bundle. No Local/Public Action requires that bundle.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {BUNDLE_FILE,bundleMetadata} from './official-bundle.mjs';
import {defaultRoot,OFFICIAL_SLUG} from './registry-packs.mjs';
import {linkedOfficialBundle} from './official-dev-link.mjs';

const stores=new Map();
const absent=()=>({available:false,balance:null,usage:[],history:[],pending:[]});
export async function officialBilling(file){
 const root=defaultRoot();
 const dir=file?path.dirname(file):linkedOfficialBundle(root)??path.join(root,OFFICIAL_SLUG,'current');
 if(!bundleMetadata(dir))return null;
 const real=fs.realpathSync(dir),entry=path.join(real,BUNDLE_FILE);
 if(!stores.has(real)){
  const module=await import(pathToFileURL(entry).href);
  if(module.billingVersion!==1||typeof module.createBilling!=='function')return null;
  const store=module.createBilling();
  stores.set(real,{store});
 }
 return stores.get(real);
}
async function required(){
 const billing=await officialBilling();
 if(!billing)throw Error('Install or update Official Actions to enable Credits');
 return billing.store;
}
const facade=Object.freeze({
 async status(){const billing=await officialBilling();return billing?{available:true,...billing.store.status()}:absent()},
 async topup(cents){return (await required()).topup(cents)},
 async refresh(){const billing=await officialBilling();return billing?{available:true,...await billing.store.refresh()}:absent()},
 async importReceipt(receipt){return (await required()).importReceipt(receipt)}
});
export function localCredits(){return facade}
