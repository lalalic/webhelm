import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {CONFIG_ROOT} from '../../config-paths.mjs';
import {DEFAULT_PROFILE,profileLayout,requireProfile} from '../../profile-selection.mjs';

const marker='profile-rename.json';
const cli=fileURLToPath(new URL('../../../bin/webhelm.mjs',import.meta.url));
function exists(file){return !!fs.lstatSync(file,{throwIfNoEntry:false})}
export function prepareRenameLayout(name,newName){
 const old=requireProfile(name),next=profileLayout(newName);
 if(name===DEFAULT_PROFILE||newName===DEFAULT_PROFILE||name===newName)throw Error('Invalid Profile rename');
 if(exists(next.config)||exists(next.local))throw Error('Profile name already exists: '+newName);
 if(fs.lstatSync(old.profile_dir,{throwIfNoEntry:false})?.isSymbolicLink())throw Error('Profile Chrome directory is a symlink');
 if(exists(path.join(old.config,marker)))throw Error('Previous Profile rename requires recovery');
 return {old,next};
}

// The caller owns the shared maintenance lock and has verified that Chrome
// and all Sessions have exited. Preserve both trees, including login data.
export function moveRenamedProfile({old,next},{rename=fs.renameSync}={}){
 const checked=prepareRenameLayout(old.name,next.name);
 if(JSON.stringify(checked)!==JSON.stringify({old,next}))throw Error('Profile rename identity changed');
 const stateFile=path.join(old.config,'managed-chrome.json');
 const previous=exists(stateFile)?fs.readFileSync(stateFile):null;
 const state=previous?JSON.parse(previous):null;
 if(state&&state.profile_dir!==old.profile_dir)throw Error('Saved Chrome Profile identity changed');
 const journal=path.join(old.config,marker);
 let localMoved=false,configMoved=false;
 fs.writeFileSync(journal,JSON.stringify({previousProfile:old.name,profile:next.name}),{flag:'wx',mode:0o600});
 try{
  if(state)fs.writeFileSync(stateFile,JSON.stringify({...state,profile_dir:next.profile_dir}));
  rename(old.local,next.local);localMoved=true;
  rename(old.config,next.config);configMoved=true;
 }catch(error){
  // No recursive deletion or overwrite is permitted in recovery.
  try{
   if(configMoved)rename(next.config,old.config);
   if(localMoved)rename(next.local,old.local);
   if(previous)fs.writeFileSync(stateFile,previous);
   fs.unlinkSync(journal);
  }catch(rollback){throw Error('Profile rename requires manual recovery: '+rollback.message)}
  throw error;
 }
 return next;
}

export function launchRenamedProfile(name,config){
 const log=fs.openSync(path.join(config,'profile-rename-start.log'),'a',0o600);
 try{
  const child=spawn(process.execPath,[cli,'profile','start',name],{
   detached:true,stdio:['ignore',log,log],env:{...process.env,WEBHELM_PROFILE:name},
  });
  child.unref();
 }finally{fs.closeSync(log)}
}

// The old group name remains in Chrome extension storage until startup.
// Use the existing lossless idle-group migration before accepting Sessions.
export async function migrateProfileWorkspace(extensionCall,{activeLegacySessions,profile,configRoot=CONFIG_ROOT}){
 const file=path.join(configRoot,marker);
 if(!exists(file))return extensionCall(null,'workspace.migrateDefault',{activeLegacySessions,profile});
 const receipt=JSON.parse(fs.readFileSync(file,'utf8'));
 if(receipt.profile!==profile||receipt.previousProfile===profile||receipt.previousProfile===DEFAULT_PROFILE)
  throw Error('Invalid Profile rename receipt');
 profileLayout(receipt.previousProfile);
 const result=await extensionCall(null,'workspace.migrateDefault',{activeLegacySessions,profile,previousProfile:receipt.previousProfile});
 if(result.deferred||result.legacyPreserved||result.name!=='WebHelm - '+profile)
  throw Error('Renamed Profile group migration is not ready');
 fs.unlinkSync(file);
 return result;
}
