import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {CONFIG_ROOT} from './config-paths.mjs';

const official='https://webhelm.qili2.com';
const staging='https://webhelm-cloud-staging.lalalic-48f.workers.dev';
export function accountOrigin(base=official){
  const url=new URL(base);
  if(url.protocol!=='https:'||url.username||url.password||url.pathname!=='/'||url.search||url.hash)
    throw Error('Registry account requires a plain HTTPS origin');
  if(![official,staging].includes(url.origin))throw Error('Device pairing is available only for the official WebHelm registries');
  return url.origin;
}
function locationFor(origin,root=CONFIG_ROOT){
  return path.join(root,'registry-accounts',createHash('sha256').update(origin).digest('hex')+'.json');
}
function credential(origin,root){
  const file=locationFor(origin,root);
  if(!fs.existsSync(file))return null;
  const parent=fs.lstatSync(path.dirname(file));
  if(!parent.isDirectory()||parent.isSymbolicLink()||(parent.mode&0o077)!==0)throw Error('Unsafe registry credential directory');
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.isSymbolicLink()||(stat.mode&0o077)!==0)throw Error('Unsafe registry credential file');
  const data=JSON.parse(fs.readFileSync(file,'utf8'));
  if(data.origin!==origin||!/^whd_[a-f0-9]{64}$/.test(data.token||''))throw Error('Invalid registry credential');
  return data;
}
export function pairedToken(base=official,root){
  let origin;
  try{origin=accountOrigin(base)}catch{return undefined}
  const data=credential(origin,root);
  return data?.token;
}
async function api(origin,route,{token,body,fetcher=fetch}={}){
  const response=await fetcher(origin+'/api/v1/'+route,{
    method:body===undefined?'GET':'POST',
    headers:{...(body===undefined?{}:{'content-type':'application/json'}),...(token?{authorization:'Bearer '+token}:{})},
    body:body===undefined?undefined:JSON.stringify(body),
    redirect:'error',signal:AbortSignal.timeout(15000)
  });
  if(!response.ok)throw Error('Registry account request failed: '+response.status);
  return response.json();
}
export async function pairRegistryDevice(code,{base,root=CONFIG_ROOT,fetcher}={}){
  const origin=accountOrigin(base);
  if(!/^[a-f0-9]{48}$/.test(code))throw Error('Invalid one-time pairing code');
  if(credential(origin,root))throw Error('Device already paired; unpair it before pairing again');
  const file=locationFor(origin,root),dir=path.dirname(file);
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const stat=fs.lstatSync(dir);
  if(!stat.isDirectory()||stat.isSymbolicLink()||(stat.mode&0o077)!==0)throw Error('Unsafe registry credential directory');
  const result=await api(origin,'devices/redeem',{body:{code},fetcher});
  if(!/^whd_[a-f0-9]{64}$/.test(result.token||''))throw Error('Invalid device credential response');
  const temporary=file+'.'+randomUUID();
  try{
    fs.writeFileSync(temporary,JSON.stringify({origin,token:result.token}),{mode:0o600,flag:'wx'});
    fs.linkSync(temporary,file);
  }finally{fs.rmSync(temporary,{force:true})}
  return {paired:true,origin};
}
export async function registryEntitlements({base,root=CONFIG_ROOT,fetcher}={}){
  const origin=accountOrigin(base),token=credential(origin,root)?.token;
  if(!token)throw Error('Device is not paired; run webhelm pack pair');
  return api(origin,'me/entitlements',{token,fetcher});
}
export async function unpairRegistryDevice({base,root=CONFIG_ROOT,fetcher}={}){
  const origin=accountOrigin(base),data=credential(origin,root);
  if(!data)return {paired:false,origin};
  await api(origin,'devices/revoke',{token:data.token,body:{},fetcher});
  fs.rmSync(locationFor(origin,root));
  return {paired:false,origin};
}
