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
const run=promisify(execFile);
const cli=fileURLToPath(new URL('../../../bin/webhelm.mjs',import.meta.url));
export function profileView(){
 return {current:PROFILE_NAME,profiles:listProfiles().map(({name,default:isDefault,daemon_lock_live})=>({name,default:isDefault,running:daemon_lock_live}))};
}
export function createManagedProfile(name){
 const unlock=lockSharedMaintenance();
 try{createProfile(name);return profileView()}finally{unlock()}
}
async function targetRuntime(name){
 const env={...process.env,WEBHELM_PROFILE:name};
 const call=async command=>JSON.parse((await run(process.execPath,[cli,'profile',command,name],{env,timeout:60000,maxBuffer:1024*1024})).stdout.trim().split('\n').at(-1));
 const status=await call('status');
 if(status.profile!==name)throw Error('Target Profile Runtime identity is uncertain');
 if(status.running)return status.managed_chrome;
 const ready=await call('start');
 if(ready.profile!==name||ready.status!=='ready')throw Error('Target Profile Runtime identity is uncertain');
 return ready.managed_chrome;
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
 const client=await connect('http://127.0.0.1:'+chrome.port);
 async function rpc(method,args={}){
  const reply=await client.evaluate('globalThis.browserWorkspaceManagerRpc('+JSON.stringify({method,args})+')');
  if(!reply?.ok)throw Error(reply?.error?.message||'Target Profile did not respond');
  return reply.result;
 }
 try{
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
 }finally{client.close()}
}
