import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {PROFILE_NAME} from '../../config-paths.mjs';
import {createProfile,listProfiles,requireProfile,profileName,lockSharedMaintenance,DEFAULT_PROFILE} from '../../profile-selection.mjs';
import {removeProfileDirectories} from './profile-delete.mjs';
import {connect} from '../../extension-direct-update.mjs';
import {prepareRenameLayout} from './profile-rename.mjs';
const run=promisify(execFile);
const cli=fileURLToPath(new URL('../../../bin/webhelm.mjs',import.meta.url));
export function profileView(){
 return {current:PROFILE_NAME,profiles:listProfiles().map(({name,default:isDefault,daemon_lock_live})=>({name,default:isDefault,running:daemon_lock_live}))};
}
async function profileCommand(name,command){
 const env={...process.env,WEBHELM_PROFILE:name};
 const result=await run(process.execPath,[cli,'profile',command,name],{env,timeout:60000,maxBuffer:1024*1024});
 const receipt=JSON.parse(result.stdout.trim().split('\n').at(-1));
 if(receipt.profile!==name)throw Error('Target Profile Runtime identity is uncertain');
 return receipt;
}
function checkChrome(name,chrome){
 const layout=requireProfile(name);
 if(chrome?.mode!=='managed'||chrome.profile_dir!==layout.profile_dir||!Number.isSafeInteger(chrome.pid)||chrome.pid<=1||
    !Number.isSafeInteger(chrome.port)||chrome.port<1024||chrome.port>65535)throw Error('Target Profile Chrome identity is uncertain');
 return chrome;
}
async function withTargetControl(name,chrome,fn){
 checkChrome(name,chrome);
 const client=await connect('http://127.0.0.1:'+chrome.port);
 try{
  return await fn(async(method,args={})=>{
   const reply=await client.evaluate('globalThis.browserWorkspaceManagerRpc('+JSON.stringify({method,args})+')');
   if(!reply?.ok)throw Error(reply?.error?.message||'Target Profile did not respond');
   return reply.result;
  });
 }finally{client.close()}
}
async function readyProfile(name){
 const ready=await profileCommand(name,'start');
 if(ready.status!=='ready'||ready.chrome_guard?.status!=='healthy'||ready.chrome_guard.skipped)
  throw Error('Target Profile Chrome is not healthy');
 const deadline=Date.now()+18000;
 let last;
 while(Date.now()<deadline){
  try{
   await withTargetControl(name,ready.managed_chrome,async rpc=>{
    const state=await rpc('workspace.control.profileStatus');
    if(!state.connected||state.profile!==name)throw Error('Target Profile Extension is not ready');
   });
   return ready;
  }catch(error){last=error;await sleep(300)}
 }
 throw Error(last?.message||'Target Profile Extension readiness unconfirmed');
}
export async function createManagedProfile(name){
 const unlock=lockSharedMaintenance();
 try{createProfile(name)}finally{unlock()}
 // Startup takes the shared maintenance lock itself. Do not hold it here.
 try{await readyProfile(name)}catch(error){
  // Startup can already have created Chrome data. Never delete it on failure.
  throw Error('Profile '+name+' was created, but Chrome startup failed: '+error.message);
 }
 return profileView();
}
async function targetRuntime(name){
 const status=await profileCommand(name,'status');
 if(status.running)return checkChrome(name,status.managed_chrome);
 return (await readyProfile(name)).managed_chrome;
}
export async function renameOtherProfile(name,newName){
 const {old,next}=prepareRenameLayout(name,newName);
 if(name===PROFILE_NAME)throw Error('Invalid other Profile rename');
 const chrome=await targetRuntime(name);
 return withTargetControl(name,chrome,async rpc=>{
  const state=await rpc('workspace.control.profileStatus');
  if(!state.connected||state.profile!==name)throw Error('Target Profile Extension identity changed');
  const {id}=await rpc('workspace.control.profileRename',{profile:name,newName});
  const deadline=Date.now()+90000;
  while(Date.now()<deadline){
   if(!fs.existsSync(old.config)&&!fs.existsSync(old.local)&&fs.existsSync(next.config)&&fs.existsSync(next.local)){
    const status=await profileCommand(newName,'status').catch(()=>null);
    if(status?.running&&!fs.existsSync(path.join(next.config,'profile-rename.json'))){
     await readyProfile(newName);return profileView();
    }
   }else{
    const status=await rpc('workspace.control.profileStatus').catch(()=>null);
    if(status?.lastResult?.id===id&&!status.lastResult.ok)throw Error(status.lastResult.error);
   }
   await sleep(300);
  }
  throw Error('Profile rename or restart unconfirmed; refresh before retrying');
 });
}
export async function deleteOtherProfile(name){
 profileName(name);
 if(name===DEFAULT_PROFILE||name===PROFILE_NAME)throw Error('Invalid other Profile deletion');
 const layout=requireProfile(name);
 // A never-launched Profile has no Chrome or Runtime; fence startup first.
 const unlock=lockSharedMaintenance();
 try{
  if(!fs.existsSync(layout.profile_dir)&&!fs.existsSync(path.join(layout.config,'managed-chrome.json'))&&!fs.existsSync(path.join(layout.config,'runtime'))){
   removeProfileDirectories(layout);return profileView();
  }
 }finally{unlock()}
 // Reuse the target's own Runtime/Chrome ownership checks. The target must
 // fence its Sessions, queue and leases before closing its own browser.
 const chrome=await targetRuntime(name);
 if(chrome?.mode!=='managed'||chrome.profile_dir!==layout.profile_dir||!Number.isSafeInteger(chrome.port)||chrome.port<1024||chrome.port>65535)throw Error('Target Profile Chrome identity is uncertain');
 return withTargetControl(name,chrome,async rpc=>{
  const state=await rpc('workspace.control.profileStatus');
  if(!state.connected||state.profile!==name)throw Error('Target Profile Extension identity changed');
  const {id}=await rpc('workspace.control.profileDelete',{profile:name});
  const deadline=Date.now()+60000;
  while(Date.now()<deadline){
   if(!fs.existsSync(layout.config)&&!fs.existsSync(layout.local))return profileView();
   const status=await rpc('workspace.control.profileStatus').catch(()=>null);
   if(status?.lastResult?.id===id&&!status.lastResult.ok)throw Error(status.lastResult.error);
   await sleep(250);
  }
  throw Error('Target Profile deletion unconfirmed; refresh before retrying');
 });
}
