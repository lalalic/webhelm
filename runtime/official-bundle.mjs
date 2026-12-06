import fs from 'node:fs';
import path from 'node:path';
import {createHash,verify} from 'node:crypto';
import {pathToFileURL} from 'node:url';

export const BUNDLE_FILE='official-actions.mjs';
const slug=/^[a-z0-9][a-z0-9-]*$/;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const cache=new Map();
export const officialPublicKey=()=>fs.readFileSync(new URL('./official-signing-public.pem',import.meta.url));
export function validateBundleManifest(metadata){
 if(metadata?.schema!==1||!/^[a-f0-9]{40}$/.test(metadata.version)||!metadata.manifests||!metadata.queues||! /^[a-f0-9]{64}$/.test(metadata.sha256))throw Error('Invalid Official bundle manifest');
 const {version,...rest}=metadata;
 if(hash(JSON.stringify(rest)).slice(0,40)!==version)throw Error('Official bundle version mismatch');
 const names=Object.keys(metadata.manifests);
 if(!names.length||names.length>100||Object.keys(metadata.queues).length!==names.length)throw Error('Invalid Official bundle platform count');
 for(const p of names){
  const m=metadata.manifests[p],q=metadata.queues[p];
  if(!slug.test(p)||m?.platform!==p||!m.actions||Array.isArray(m.actions)||!Array.isArray(q)||q.some(n=>!slug.test(n))||new Set(q).size!==q.length)throw Error('Invalid Official bundle platform '+p);
  const a=Object.keys(m.actions).map(n=>n.replaceAll('_','-'));
  if(!a.length||a.length>250||a.some(n=>!slug.test(n))||new Set(a).size!==a.length)throw Error('Invalid Official bundle actions '+p);
 }
 return metadata;
}
export function verifySignedManifest(receipt,signature,publicKey=officialPublicKey()){
 if(typeof receipt!=='string'||Buffer.byteLength(receipt)>2_000_000||typeof signature!=='string'||signature.length>128||!verify(null,Buffer.from(receipt),publicKey,Buffer.from(signature,'base64')))throw Error('Official bundle signature verification failed');
 return validateBundleManifest(JSON.parse(receipt));
}
export function verifyBundleFiles(dir,{publicKey=officialPublicKey()}={}){
 const manifestFile=path.join(dir,'manifest.json'),file=path.join(dir,BUNDLE_FILE);
 for(const [name,max] of [[manifestFile,2_000_000],[file,30_000_000]]){
  const stat=fs.lstatSync(name);if(!stat.isFile()||stat.size>max)throw Error('Invalid Official bundle file');
 }
 const receipt=fs.readFileSync(manifestFile,'utf8');
 const signatureFile=path.join(dir,'manifest.sig'),stat=fs.lstatSync(signatureFile);
 if(!stat.isFile()||stat.size>1024)throw Error('Invalid Official signature file');
 const metadata=verifySignedManifest(receipt,fs.readFileSync(signatureFile,'utf8').trim(),publicKey);
 if(hash(fs.readFileSync(file))!==metadata.sha256)throw Error('Official bundle content digest mismatch');
 return metadata;
}
// The verified immutable artifact is selected by version directory. Cache only
// its metadata, never the mutable current symlink or a developer checkout.
export function bundleMetadata(dir){
 if(!fs.existsSync(path.join(dir,BUNDLE_FILE)))return null;
 const real=fs.realpathSync(dir);
 const signature=['manifest.json','manifest.sig',BUNDLE_FILE].map(n=>{const st=fs.lstatSync(path.join(real,n));return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`}).join('/');
 if(cache.get(real)?.signature!==signature){
  const metadata=verifyBundleFiles(real);
  if(path.basename(real)!==metadata.version)throw Error('Official bundle directory version mismatch');
  cache.set(real,{signature,metadata});
 }
 return cache.get(real).metadata;
}
export async function loadRegisteredModule(file,platform,name,{bundle=false,queue=false,revision}={}){
 if(bundle)bundleMetadata(path.dirname(file));
 const m=await import(pathToFileURL(file).href+'?version='+encodeURIComponent(revision??fs.statSync(file).mtimeMs));
 if(!bundle)return m;
 const entry=queue?m.queueModule?.(platform,name):m.actionModule?.(platform,name.replaceAll('_','-'));
 if(!entry)throw Error('Missing Official bundle entry '+platform+'/'+name);
 return entry;
}
