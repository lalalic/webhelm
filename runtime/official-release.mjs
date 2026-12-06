import fs from 'node:fs';
import path from 'node:path';
import {BUNDLE_FILE,verifySignedManifest,verifyBundleFiles} from './official-bundle.mjs';

// Public release assets contain only the compiled module and signed metadata.
const BASE='https://github.com/lalalic/webhelm/releases/download/';
const tag=version=>version?'official-actions-'+version:'official-actions-current';
async function bytes(url,max,{fetch:download=fetch,signal}={}){
 const r=await download(url,{redirect:'follow',signal:signal||AbortSignal.timeout(30000),headers:{'user-agent':'webhelm-runtime'}});
 if(!r.ok||!r.body)throw Error('Official release HTTP '+r.status);
 if(Number(r.headers.get('content-length'))>max)throw Error('Official release too large');
 const reader=r.body.getReader(),chunks=[];let total=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;total+=value.length;if(total>max)throw Error('Official release too large');chunks.push(value)}}finally{await reader.cancel().catch(()=>{})}
 return Buffer.concat(chunks,total);
}
export async function fetchOfficialManifest(version,options={}){
 if(version!==undefined&&!/^[a-f0-9]{40}$/.test(version))throw Error('Invalid Official release version');
 // The current pointer is mutable; GitHub's CDN can serve the previous asset.
 const url=BASE+tag(version)+'/signed-manifest.json'+(version?'':'?refresh='+Date.now());
 const envelope=JSON.parse((await bytes(url,3_000_000,options)).toString());
 const metadata=verifySignedManifest(envelope.receipt,envelope.signature,options.publicKey);
 if(version&&version!==metadata.version)throw Error('Official release version mismatch');
 return {...envelope,metadata};
}
export async function downloadOfficialBundle(version,dir,options={}){
 const {metadata,receipt,signature}=await fetchOfficialManifest(version,options);
 const payload=await bytes(BASE+tag(version)+'/'+BUNDLE_FILE,30_000_000,options);
 fs.writeFileSync(path.join(dir,BUNDLE_FILE),payload,{flag:'wx',mode:0o600});
 fs.writeFileSync(path.join(dir,'manifest.json'),receipt,{flag:'wx',mode:0o600});
 fs.writeFileSync(path.join(dir,'manifest.sig'),signature+'\n',{flag:'wx',mode:0o600});
 verifyBundleFiles(dir,{publicKey:options.publicKey});
 return metadata;
}
export function releaseCatalog(metadata){
 const tags=x=>Array.isArray(x)?[...new Set(x.filter(t=>typeof t==='string'&&t.trim()).map(t=>t.trim().slice(0,80)))].slice(0,3):[];
 return Object.fromEntries(Object.entries(metadata.manifests).map(([name,m])=>[name,{title:m.display_name||name,description:typeof m.description==='string'?m.description.trim().slice(0,240):'',tags:tags(m.tags),actions:Object.entries(m.actions).map(([a,raw])=>{
  const v=typeof raw==='object'?raw:{},key=a.replaceAll('_','-');
  return {name:key,title:v.title||key,description:v.description||'',tags:tags(v.tags).length?tags(v.tags):tags(m.tags),credits:v.credits??0,fields:v.fields??(key==='post'?m.fields:undefined),media:v.media??(key==='post'?m.media:undefined),notes:v.notes,output:v.output};
 })}]));
}
