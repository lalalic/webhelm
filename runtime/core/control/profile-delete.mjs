import fs from 'node:fs';
import {requireProfile,DEFAULT_PROFILE,lockSharedMaintenance} from '../../profile-selection.mjs';
import {setTimeout as sleep} from 'node:timers/promises';
import {prepareRenameLayout,moveRenamedProfile,launchRenamedProfile} from './profile-rename.mjs';
import {openVault} from '../../vault/vault-store.mjs';
export {migrateProfileWorkspace} from './profile-rename.mjs';

// Fence the Runtime before processing deletion. No arbitrary directory,
// PID, command or Profile name may come from the browser.
export async function prepareProfileDeletion({name,busy,pause,release,queue,restartState,chrome,closeChrome,shutdown,lock=lockSharedMaintenance,layoutFor=requireProfile,renameTo}){
 if(name===DEFAULT_PROFILE)throw Error(renameTo===undefined?'Default Profile cannot be deleted':'Default Profile cannot be renamed');
 const unlock=lock();
 let paused=false;
 try{
  const layout=layoutFor(name);
  const renameLayout=renameTo===undefined?null:prepareRenameLayout(name,renameTo);
  const busyMessage='Finish active Sessions and Queue work before '+(renameLayout?'renaming':'deleting')+' this Profile';
  const check=()=>{if(busy())throw Error(busyMessage)};
  check();pause();paused=true;
  await queue?.stopScheduler();
  const plan=await restartState();
  check();
  if(!plan.restart_allowed||plan.session_count||plan.blocking_lease_count)throw Error(busyMessage);
  const browser=await chrome();
  if(browser.mode!=='managed'||browser.profile_dir!==layout.profile_dir||!Number.isSafeInteger(browser.pid)||browser.pid<=1)throw Error('Profile Chrome identity is uncertain');
  // Called only for a confirmed, fenced deletion request.
  return async()=>{
   try{
    await closeChrome(browser);
    await shutdown(renameLayout?{renameLayout,unlock}:{deleteLayout:layout,unlock});
   }catch(e){release();unlock();throw e;}
  };
 }catch(e){if(paused)release();unlock();throw e;}
}
export async function closeProfileChrome(receipt,current,browser){
 if(current?.pid!==receipt.pid||current?.profile_dir!==receipt.profile_dir||!browser||browser.closed)throw Error('Profile Chrome identity changed');
 await browser.send('Browser.close').catch(()=>{});
 await waitForBrowserExit(receipt.pid);
}
export async function waitForBrowserExit(pid,{alive=p=>{try{process.kill(p,0);return true}catch(e){if(e.code==='ESRCH')return false;throw e}},wait=sleep}={}){
 for(let i=0;i<100;i++){if(!alive(pid))return;await wait(100)}
 throw Error('Profile Chrome did not exit; no Profile files were deleted');
}
export function removeProfileDirectories(layout){
 // Revalidate the exact named paths, and never follow a symlink.
 const current=requireProfile(layout.name);
 if(layout.name===DEFAULT_PROFILE||current.config!==layout.config||current.local!==layout.local)throw Error('Invalid Profile deletion target');
 if(fs.lstatSync(current.profile_dir,{throwIfNoEntry:false})?.isSymbolicLink())throw Error('Profile Chrome directory is a symlink');
 // Forget the Vault key too (it may live outside these folders, in the Keychain).
 try{openVault(current).destroy()}catch{}
 fs.rmSync(current.local,{recursive:true});
 fs.rmSync(current.config,{recursive:true});
}


// Called after the Runtime and Chrome shutdown cleanup has completed.
// Retain the shared lock through the directory transaction, but release it
// before the renamed Runtime starts and acquires its own startup lock.
export function finishProfileLifecycle({deleteLayout,renameLayout,unlock}){
 let next;
 try{
  if(deleteLayout)removeProfileDirectories(deleteLayout);
  if(renameLayout)next=moveRenamedProfile(renameLayout);
 }finally{unlock?.()}
 if(next)launchRenamedProfile(next.name,next.config);
}
