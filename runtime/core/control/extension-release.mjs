import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {EXTENSION_HOME,EXTENSION_ID,extensionVersion,stageExtension,ensureExtensionLoaded} from '../../extension-manager.mjs';
import {installedVersion,reloadAndVerify} from '../../extension-direct-update.mjs';
import {migrateIdleTabs,restoreIdleTabs} from '../../idle-migration.mjs';
function readInstalled(dir){
  const m=JSON.parse(fs.readFileSync(path.join(dir,'manifest.json'),'utf8'));
  const hash=crypto.createHash('sha256').update(Buffer.from(m.key,'base64')).digest('hex').slice(0,32);
  const id=[...hash].map(c=>String.fromCharCode(97+parseInt(c,16))).join('');
  if(id!==EXTENSION_ID||m.manifest_version!==3||!/^\d+\.\d+\.\d+$/.test(m.version))throw Error('Invalid installed Extension identity');
  return m.version;
}
export async function connectInstalledExtension(browser,chrome,{skip=false,dir=EXTENSION_HOME,allowMissing=false}={}){
  if(skip)return {skipped:true};
  // The initial installation is separate from subsequent Runtime starts.
  if(!fs.existsSync(path.join(dir,'manifest.json'))){
    if(chrome.reused)throw Error('Extension is missing in running Chrome; use explicit setup');
    return ensureExtensionLoaded(browser,{extensionDir:dir});
  }
  const version=readInstalled(dir);
  let state;
  try{state=await browser.send('Extensions.getExtensions');}
  catch(e){if(!/Method not available|wasn't found|Method not found|not supported/i.test(e.message))throw e;}
  if(state){
    const entry=state.extensions?.find(e=>e.id===EXTENSION_ID);
    if(entry?.enabled&&entry.version===version&&fs.realpathSync(entry.path)===fs.realpathSync(dir))return {version,path:dir,method:'existing'};
    if(!entry&&(!chrome.reused||allowMissing)){
      const loaded=await browser.send('Extensions.loadUnpacked',{path:dir});
      if(loaded.id!==EXTENSION_ID)throw Error('Unexpected Extension ID');
      return {version,path:dir,method:chrome.reused?'restore-missing':'initial-install'};
    }
    throw Error('Existing Chrome Extension mismatch; explicit maintenance required');
  }
  // Legacy Chrome already loads the installed directory through launch flags.
  const observed=await installedVersion(chrome.endpoint);
  if(observed!==version)throw Error('Existing Chrome Extension version mismatch');
  return {version,path:dir,method:'startup-flags'};
}
export async function updateInstalledExtension(endpoint,{dir=EXTENSION_HOME,version=extensionVersion,stage=stageExtension,reload=reloadAndVerify,migrate=migrateIdleTabs,restore=restoreIdleTabs,observe=installedVersion}={}){
  if(process.env.WEBHELM_SOURCE_MODE==='1')throw Error('Source checkout Extension must be maintained explicitly');
  if(fs.lstatSync(dir).isSymbolicLink())throw Error('Refusing to replace Extension symlink');
  const old=readInstalled(dir);
  if(await observe(endpoint)!==old)throw Error('Existing Extension identity/version mismatch');
  const backup=fs.mkdtempSync(path.join(path.dirname(dir),'.webhelm-extension-transaction-'));
  let receipt,changed=false,attempted=false,retainBackup=false;
  try{
    fs.cpSync(dir,path.join(backup,'extension'),{recursive:true});
    if(old!==version||!fs.readFileSync(path.join(dir,'workspace-state.mjs'),'utf8').includes('configureIdleOrigin('))receipt=await migrate(endpoint);
    const staged=stage(dir);changed=staged.updated===true;
    if(!changed&&old===version)return {status:'current',version,updated:false};
    attempted=true;
    await reload(endpoint,version);
    return {status:'updated',from:old,version,updated:true};
  }catch(e){
    try{
      if(changed){fs.rmSync(dir,{recursive:true});fs.renameSync(path.join(backup,'extension'),dir);}
      if(attempted)await reload(endpoint,old);
      if(receipt)await restore(endpoint,receipt);
    }catch(rollback){retainBackup=true;e.message+='; Extension rollback failed: '+rollback.message+'; backup retained at '+backup;}
    throw e;
  }finally{if(!retainBackup)fs.rmSync(backup,{recursive:true,force:true});}
}
