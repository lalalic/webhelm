import {PROFILE_NAME} from '../../config-paths.mjs';
import {readIdlePort} from '../../idle-config.mjs';
import {configureIdleHost} from '../../idle-host.mjs';
import {EXTENSION_ID,EXTENSION_HOME} from '../../extension-manager.mjs';

// Chrome may report a new unpacked Extension enabled before its MV3 worker
// is runnable. Only repair an uninitialized named profile, before any lease
// exists. Never reload an existing/default browser's Extension.
export async function initializeProfileIdle(browser,chrome,{existing=null,allowRecovery=false,profile=PROFILE_NAME,readPort=readIdlePort,configure=configureIdleHost,dir=EXTENSION_HOME}={}){
 try{return await configure(chrome.endpoint,{existing})}
 catch(error){
  if(!error.idleReadinessFailure||!allowRecovery||profile==='default'||(!chrome.extensionRestored&&(existing||readPort()!==null)))throw error;
  const state=await browser.send('Extensions.getExtensions');
  const entry=state.extensions?.find(e=>e.id===EXTENSION_ID&&e.enabled&&e.path===dir);
  if(!entry)throw error;
  const loaded=await browser.send('Extensions.loadUnpacked',{path:dir});
  if(loaded.id!==EXTENSION_ID)throw Error('Unexpected Extension ID during first Profile initialization');
  console.warn('WebHelm: recovered first Profile Extension worker ('+profile+')');
  return configure(chrome.endpoint,{existing});
 }
}
