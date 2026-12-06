import fs from 'node:fs';
import {requireProfile,DEFAULT_PROFILE,lockSharedMaintenance} from '../../profile-selection.mjs';
import {setTimeout as sleep} from 'node:timers/promises';

// Fence the Runtime before processing deletion. No arbitrary directory,
// PID, command or Profile name may come from the browser.
export async function prepareProfileDeletion({name,busy,pause,release,queue,restartState,chrome,closeChrome,shutdown,lock=lockSharedMaintenance,layoutFor=requireProfile}){
 if(name===DEFAULT_PROFILE)throw Error('Default Profile cannot be deleted');
 const unlock=lock();
 let paused=false;
 try{
  const layout=layoutFor(name);
  const check=()=>{if(busy())throw Error('Finish active Sessions and Queue work before deleting this Profile')};
  check();pause();paused=true;
  await queue?.stopScheduler();
  const plan=await restartState();
  check();
  if(!plan.restart_allowed||plan.session_count||plan.blocking_lease_count)throw Error('Finish active Sessions and Queue work before deleting this Profile');
  const browser=await chrome();
  if(browser.mode!=='managed'||browser.profile_dir!==layout.profile_dir||!Number.isSafeInteger(browser.pid)||browser.pid<=1)throw Error('Profile Chrome identity is uncertain');
  // Called only for a confirmed, fenced deletion request.
  return async()=>{
   try{
    await closeChrome(browser);
    await shutdown({deleteLayout:layout,unlock});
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
 fs.rmSync(current.local,{recursive:true});
 fs.rmSync(current.config,{recursive:true});
}
