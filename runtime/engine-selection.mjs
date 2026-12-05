// Persistent explicit runtime choice. Old versions are not overwritten.
// A switch journal or unresolved Rust owner receipt blocks all autostart.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {spawn,execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {CONFIG_ROOT,RUNTIME_DIR,LOCAL_ROOT} from './config-paths.mjs';
import {releaseNode} from './device-node.mjs';
import {verifyRelease} from './release-integrity.mjs';
import {installedVersion,reloadAndVerify} from './extension-direct-update.mjs';
import {migrateIdleTabs,restoreIdleTabs} from './idle-migration.mjs';
import {pathToFileURL} from 'node:url';

const selectionPath=path.join(CONFIG_ROOT,'engine-selection.json');
const extensionSelectionPath=path.join(CONFIG_ROOT,'extension-selection.json');
const switchPath=path.join(CONFIG_ROOT,'engine-switch.lock');
const running=path.join(RUNTIME_DIR,'running-generation.json');
const abandoned=path.join(RUNTIME_DIR,'abandoned-recovery.json');
const socket=path.join(RUNTIME_DIR,'session-node.sock'),lock=path.join(RUNTIME_DIR,'session-node.lock');
const nodeChoice={schema:1,engine:'node'};
function present(p){try{fs.lstatSync(p);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
function readPrivate(file){
 const st=fs.lstatSync(file);
 if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o077)!==0||st.size>16384)throw Error('Invalid private engine receipt: '+file);
 return JSON.parse(fs.readFileSync(file,'utf8'));
}
function validateChoice(v){
 if(v?.schema!==1||!['node','rust'].includes(v.engine))throw Error('Invalid engine selection');
 if(v.engine==='rust'&&(!path.isAbsolute(v.release||'')||!/^\d+\.\d+\.\d+$/.test(v.version||'')||!/^[a-f0-9]{64}$/.test(v.sha256||'')))throw Error('Invalid Rust engine selection');
 return v;
}
export function selection(){
 return present(selectionPath)?validateChoice(readPrivate(selectionPath)):{...nodeChoice};
}
export function extensionSelection(){
 return present(extensionSelectionPath)?validateChoice(readPrivate(extensionSelectionPath)):selection();
}
async function writeExtensionChoice(value){
 validateChoice(value);
 if(value.engine!=='rust')throw Error('Extension requires a Rust release');
 const file=extensionSelectionPath+'.'+randomUUID()+'.tmp';
 const fd=await fsp.open(file,'wx',0o600);
 try{await fd.writeFile(JSON.stringify(value)+'\n');await fd.sync();}finally{await fd.close();}
 try{await fsp.rename(file,extensionSelectionPath);}finally{await fsp.rm(file,{force:true});}
}
export function assertNoSwitch(){
 if(present(switchPath))throw Error('Engine switch is in progress or unresolved; refusing implicit daemon startup');
}
export function matches(choice,p){
 if(!p?.ok)return false;
 if(choice.engine==='node')return !p.implementation||p.implementation==='node';
 return p.implementation==='rust-production'&&p.version===choice.version&&p.release_root===choice.release;
}
export function assertNoUnresolvedOwner(){
 if(present(running)||present(abandoned)||present(path.join(RUNTIME_DIR,'crash-recovery.json')))throw Error('Unresolved Rust owner receipt; refusing automatic startup');
}
function assertDefaultLayout(){
 for(const k of ['WEBHELM_RUNTIME_DIR','WEBHELM_SOCKET','WEBHELM_LOCK','WEBHELM_CDP_URL','WEBHELM_CONFIG_ROOT','WEBHELM_LOCAL_ROOT','WEBHELM_PLATFORM_DIR','WEBHELM_ACTIONS_HOME','WEBHELM_PACKS_HOME','WEBHELM_RUST_ONLY','BU_CDP_URL']){
  if(process.env[k]!==undefined)throw Error('Managed selection requires standard WebHelm paths: unset '+k);
 }
}
export async function candidate(release,sha256){
 assertDefaultLayout();
 release=await fsp.realpath(release);
 const v=await verifyRelease(release,sha256);
 return {schema:1,engine:'rust',release,sha256,version:v.version};
}
async function writeChoice(v){
 validateChoice(v);
 const file=selectionPath+'.'+randomUUID()+'.tmp';
 const fd=await fsp.open(file,'wx',0o600);
 try{await fd.writeFile(JSON.stringify(v)+'\n');await fd.sync();}finally{await fd.close();}
 try{await fsp.rename(file,selectionPath);}finally{await fsp.rm(file,{force:true});}
}
function assertVacant(){
 assertNoUnresolvedOwner();
 if(present(lock)||present(socket))throw Error('Previous daemon IPC ownership unresolved');
}
async function launch(choice,nodeEntry,{prepared=false,coldRecovery=false}={}){
 assertDefaultLayout();
 if(!coldRecovery)assertVacant();
 else if(choice.engine!=='rust'||!present(running)||present(abandoned)||present(path.join(RUNTIME_DIR,'crash-recovery.json')))throw Error('Unresolved Rust owner receipt; refusing cold recovery');
 if(choice.engine==='rust')await verifyRelease(choice.release,choice.sha256);
 const exe=choice.engine==='rust'?path.join(choice.release,'bin/webhelm-rust-dev'):process.execPath;
 const args=choice.engine==='rust'?['--supervise','--managed',choice.release]:[nodeEntry,'daemon'];
 const env={...process.env};
 delete env.WEBHELM_MANAGED_NODE;
 if(choice.engine==='rust')env.WEBHELM_MANAGED_NODE=releaseNode(choice.release);
 delete env.WEBHELM_MANAGED_PREPARED;
 delete env.WEBHELM_MANAGED_COLD_RECOVERY;
 if(coldRecovery)env.WEBHELM_MANAGED_COLD_RECOVERY="1";
 delete env.WEBHELM_MANAGED_UPGRADE_EXTENSION;
 if(prepared&&choice.engine==='rust')env.WEBHELM_MANAGED_PREPARED='1';
 const log=fs.openSync(path.join(RUNTIME_DIR,'session-node.log'),'a',0o600);
 let child;
 try{child=spawn(exe,args,{detached:true,stdio:['ignore',log,log],env});}finally{fs.closeSync(log);}
 const handle={child,exit:null,exited:null};
 handle.exit=new Promise(resolve=>{
  const finish=result=>{handle.exited=result;resolve(result);};
  child.once('exit',(code,signal)=>finish({code,signal}));
  child.once('error',error=>finish({error:error.message}));
 });
 child.unref();
 return handle;
}
async function awaitHealthy(choice,request,chromePid,attempt,profile){
 let last;
 for(let i=0;i<160;i++){
  if(attempt?.exited)throw Error("Selected daemon exited: "+JSON.stringify(attempt.exited));
  try{
   const p=await request({op:'ping'},false);
   if(matches(choice,p)&&p.chrome_guard?.status==='healthy'&&(!chromePid||p.managed_chrome?.pid===chromePid)&&(!profile||p.managed_chrome?.profile_dir===profile))return p;
   last=p?.chrome_guard?.status||p?.implementation;
  }catch(e){last=e.message;}
  await sleep(250);
 }
 throw Error('Selected daemon failed health verification: '+last);
}
function alive(pid){if(!pid)return false;try{process.kill(pid,0);return true;}catch(e){if(e.code==="ESRCH")return false;throw e;}}
async function waitVacant(pid,supervisorPid){
 for(let i=0;i<240;i++){
  if(!present(lock)&&!present(socket)&&!present(running)&&!present(abandoned)&&!alive(pid)&&!alive(supervisorPid)&&!present(path.join(RUNTIME_DIR,'crash-recovery.json')))return;
  await sleep(250);
 }
 throw Error('Previous daemon did not relinquish IPC/receipt; refusing takeover');
}
// The verified candidate provides a one-shot Rust CDP owner, after the
// incumbent has drained and before either candidate or rollback Core starts.
function refreshCapable(choice){
 if(choice.engine!=='rust')return false;
 return JSON.parse(fs.readFileSync(path.join(choice.release,'bundle-manifest.json'),'utf8')).extension_refresh===1;
}
function refreshExtension(owner,target,chromePid){
 const env={...process.env,WEBHELM_MANAGED_NODE:releaseNode(owner.release)};
 delete env.WEBHELM_MANAGED_PREPARED;delete env.WEBHELM_MANAGED_UPGRADE_EXTENSION;
 const result=JSON.parse(execFileSync(path.join(owner.release,'bin/webhelm-rust-dev'),
  ['--refresh-extension',owner.release,target.release,String(chromePid)],{env,encoding:'utf8',timeout:90000}));
 if(result.version!==target.version||result.chrome_pid!==chromePid)throw Error('Extension refresh identity mismatch');
 return result;
}
// Legacy daemons lack restart-state and must keep their old blocking behavior.
export async function sessionsPermitRestart(request, count){
 if(count===0)return true;
 if(!Number.isSafeInteger(count)||count<0)return false;
 try{
  const state=await request({op:'restart-state'},false);
  return state.restart_allowed===true&&state.blocking_session_count===0&&state.blocking_lease_count===0;
 }catch{return false;}
}
async function prepare(request,{force=false}={}){
 for(let i=0;i<80;i++){
  let r;
  try{r=await request({op:'upgrade-prepare',force},false)}
  catch(error){
   if(force&&/unknown op: upgrade-prepare|unknown command: upgrade-prepare/.test(String(error.message)))
    return {force_fallback:true,reason:'legacy_upgrade_protocol'};
   throw error;
  }
  if(r.ready)return r;
  // Older Rust daemons know upgrade-prepare but not its force flag.
  // A forced operator may signal the verified *supervisor* instead.
  if(force && r.deferred && r.reason==='daemon_busy')return {...r,force_fallback:true};
  if(r.reason==='already_preparing')throw Error('Another upgrade already prepared');
  await sleep(250);
 }
 throw Error('Daemon busy; no engine switch performed');
}
export async function startSelected(choice,request,nodeEntry){
 assertNoSwitch();assertDefaultLayout();
 if(choice.engine!=='rust')throw Error('Explicit Rust selection required');
 // Do not create a persistent start journal for a still-live owner.
 const previous=present(running)?readPrivate(running):null;
 if(previous){
  if(previous.schema!==1||previous.mode!=='managed'||[previous.pid,previous.supervisor_pid,previous.chrome?.pid].some(p=>!Number.isSafeInteger(p)||p<=1||alive(p)))throw Error('Unresolved Rust owner receipt; previous process is live or invalid');
  if(present(abandoned)||present(path.join(RUNTIME_DIR,'crash-recovery.json')))throw Error('Unresolved Rust owner receipt; recovery already pending');
 }else assertVacant();
 const fd=await fsp.open(switchPath,'wx',0o600);
 let clear=false,attempt,refreshStarted=false;
 try{
  await fd.writeFile(JSON.stringify({schema:1,pid:process.pid,operation:'start',choice})+'\n');await fd.sync();
  if(JSON.stringify(choice)!==JSON.stringify(selection()))throw Error('Engine selection changed during startup');
  if(Boolean(previous)!==present(running)||previous&&JSON.stringify(readPrivate(running))!==JSON.stringify(previous))throw Error("Owner receipt changed during startup");
  attempt=await launch(choice,nodeEntry,{coldRecovery:Boolean(previous)});
  const ready=await awaitHealthy(choice,request,undefined,attempt);
  clear=true;return ready;
 }catch(e){
  // Never clear an ambiguous launch journal or fall back to Node.
  if((!attempt||attempt.exited)&&!present(abandoned)){
   if(!present(lock)&&!present(socket)&&!present(running))clear=true;
   else if(previous&&present(running)&&JSON.stringify(readPrivate(running))===JSON.stringify(previous))clear=true;
  }
  throw e;
 }finally{await fd.close();if(clear)await fsp.unlink(switchPath);}
}
// First installation after a verified release was staged. No incumbent
// ownership is removed, even when an old lock looks stale.
export async function installSelected(next,request){
 assertDefaultLayout();validateChoice(next);
 if(next.engine!=='rust')throw Error('Rust release required');
 await verifyRelease(next.release,next.sha256);
 await fsp.mkdir(RUNTIME_DIR,{recursive:true,mode:0o700});
 const fd=await fsp.open(switchPath,'wx',0o600);
 let clear=false,attempt,refreshStarted=false;
 try{
  if(present(selectionPath))throw Error('Engine already selected; use upgrade');
  assertVacant();
  await fd.writeFile(JSON.stringify({schema:1,pid:process.pid,operation:'install',next})+'\n');await fd.sync();
  await fsp.mkdir(path.join(path.dirname(path.dirname(CONFIG_ROOT)),'.local','webhelm','chrome'),{recursive:true,mode:0o700});
  const stateFile=path.join(CONFIG_ROOT,'managed-chrome.json');
  let chromePid;
  if(present(stateFile)){
   const state=JSON.parse(await fsp.readFile(stateFile,'utf8'));
   if(alive(state.pid))chromePid=state.pid;
  }
  if(chromePid){
   if(!refreshCapable(next))throw Error('Existing Chrome requires a silent-upgrade capable release');
   refreshStarted=true;
   refreshExtension(next,next,chromePid);
  }
  await writeChoice(next);
  attempt=await launch(next,null,{prepared:Boolean(chromePid)});
  const ready=await awaitHealthy(next,request,chromePid,attempt);
  if(chromePid){
   if(!ready.upgrade_pending)throw Error('Rust installation gate not held');
   if(!(await request({op:'upgrade-release'},false)).released)throw Error('Installation release failed');
  }
  clear=true;return {changed:true,engine:'rust',pid:ready.pid,chrome_pid:ready.managed_chrome.pid};
 }catch(e){
  if(!refreshStarted&&(!attempt||attempt.exited)&&!present(lock)&&!present(socket)&&!present(running)&&!present(abandoned)&&!present(path.join(RUNTIME_DIR,'crash-recovery.json'))){
   if(present(selectionPath)&&JSON.stringify(selection())===JSON.stringify(next))await fsp.unlink(selectionPath);
   clear=true;
  }
  throw e;
 }finally{await fd.close();if(clear)await fsp.unlink(switchPath);}
}
export function legacyEntry(){
 const root=process.env.WEBHELM_LEGACY_RUNTIME_ROOT||path.join(path.dirname(path.dirname(CONFIG_ROOT)),'.local/share/webhelm/runtime-current');
 const entry=path.join(root,'runtime/node-daemon.mjs');
 return fs.existsSync(entry)?fs.realpathSync(entry):null;
}
// Switch only a healthy idle incumbent. Keep a durable exclusive journal
// throughout stop/start. Failed activation can roll back only after the
// attempted child exits and all ownership markers are absent.
// Separate Extension maintenance from Runtime-only replacement.
// Extension reload is independent of the Runtime lifecycle. In particular,
// do not stop a healthy WebHelm Session just to update the MV3 worker.
export async function updateExtension(target,{request,force=false}){
 if(!force&&process.env.WEBHELM_EXTENSION_UPDATE_APPROVED!=='1')throw Error('Explicit Extension update approval required');
 assertDefaultLayout();validateChoice(target);
 if(target.engine!=='rust')throw Error('Extension requires a verified Rust release');
 await verifyRelease(target.release,target.sha256);
 const current=selection(),previous=extensionSelection();
 if(current.engine!=='rust'||target.version!==current.version)throw Error('Extension target must match the running Runtime version');
 await verifyRelease(previous.release,previous.sha256);
 const updateLock=path.join(RUNTIME_DIR,'auto-upgrade.lock');
 const journal=path.join(CONFIG_ROOT,'extension-update.lock');
 const updater=await fsp.open(updateLock,'wx',0o600);
 let receipt,staged=false,chromePid,uncertain=false,migration=null;
 try{
  if(present(switchPath))throw Error('Runtime upgrade already in progress');
  receipt=await fsp.open(journal,'wx',0o600);
  await updater.writeFile(String(process.pid));await updater.sync();
  const owner=await request({op:'ping'},false);
  if(!matches(current,owner)||owner.chrome_guard?.status!=='healthy'||!owner.managed_chrome?.pid)
   throw Error('Runtime/Chrome identity mismatch; Extension update deferred');
  chromePid=owner.managed_chrome.pid;
  const endpoint=owner.managed_chrome.endpoint;
  const before=await installedVersion(endpoint);
  if(before!==previous.version)throw Error('Installed Extension differs from saved release');
  await receipt.writeFile(JSON.stringify({schema:1,pid:process.pid,chrome_pid:chromePid,previous,target})+'\n');
  await receipt.sync();
  const destination=path.join(LOCAL_ROOT,'extension');
  const stage=async choice=>{
   const source=path.join(choice.release,'runtime/extension-manager.mjs');
   const {stageExtension}=await import(pathToFileURL(source).href);
   return stageExtension(destination);
  };
  try{
   migration=await migrateIdleTabs(endpoint);
   const result=await stage(target);staged=result.updated||before!==target.version;
   if(staged||before!==target.version)await reloadAndVerify(endpoint,target.version);
   if(await installedVersion(endpoint)!==target.version)throw Error('Extension version verification failed');
   const after=await request({op:'ping'},false);
   if(!matches(current,after)||after.managed_chrome?.pid!==chromePid)
    throw Error('Runtime or Chrome identity changed during Extension update');
   await writeExtensionChoice(target);
   return {changed:false,extension_updated:true,engine:'rust',pid:after.pid,chrome_pid:chromePid,version:target.version,reloaded:staged||before!==target.version};
  }catch(error){
   try{
    if(staged){
     await stage(previous);
     await reloadAndVerify(endpoint,previous.version);
    }
    if(migration)await restoreIdleTabs(endpoint,migration);
    if(await installedVersion(endpoint)!==previous.version)throw Error('Rollback version not verified');
    await writeExtensionChoice(previous);
    return {changed:false,rolled_back:true,extension_updated:false,chrome_pid:chromePid,error:String(error.message)};
   }catch(rollback){
    uncertain=true;
    throw Error('Extension update and rollback failed; private journal retained: '+error.message+'; '+rollback.message);
   }
  }
 }finally{
  await receipt?.close();
  await updater.close();
  // Retain journal on uncertain or unverified rollback; never imply success.
  if(!uncertain&&receipt&&present(journal)){
   try{
    const active=JSON.parse(await fsp.readFile(journal,'utf8'));
    if(active.pid===process.pid)await fsp.unlink(journal);
   }catch{}
  }
  await fsp.unlink(updateLock).catch(()=>{});
 }
}
export async function switchEngine(next,{request,nodeEntry,extensionTarget=null,force=false}){
 if(typeof force!=='boolean')throw Error('force must be boolean');
 assertDefaultLayout();validateChoice(next);
 if(next.engine==='rust')await verifyRelease(next.release,next.sha256);
 if(extensionTarget){
  if(!force&&process.env.WEBHELM_EXTENSION_UPDATE_APPROVED!=='1')throw Error('Explicit Extension update approval required');
  validateChoice(extensionTarget);
  if(extensionTarget.engine!=='rust')throw Error('Invalid Extension target');
  await verifyRelease(extensionTarget.release,extensionTarget.sha256);
 }
 const old=selection();
 if(extensionTarget&&(old.engine!=='rust'||extensionTarget.version!==old.version))throw Error('Update Runtime first; Extension target must match the running Runtime version');
 if(old.engine==='rust')await verifyRelease(old.release,old.sha256);
 // Serialize with the incumbent npm updater, including its pointer stage.
 const updaterLock=path.join(RUNTIME_DIR,'auto-upgrade.lock');
 const updater=await fsp.open(updaterLock,'wx',0o600);
 let fd;
 try{
  await updater.writeFile(String(process.pid));await updater.sync();
  fd=await fsp.open(switchPath,'wx',0o600);
 }catch(error){await updater.close();await fsp.unlink(updaterLock);throw error;}
 let clear=false,prepared=false,committed=false,attempt=null;
 try{
  if(JSON.stringify(old)!==JSON.stringify(selection()))throw Error('Engine selection changed during preparation');
  await fd.writeFile(JSON.stringify({schema:1,pid:process.pid,force,old,next,...(extensionTarget?{extension_target:extensionTarget,extension_previous:extensionSelection(),operation:"extension-update"}:{operation:"runtime-swap"})})+'\n');await fd.sync();
  const incumbent=await request({op:'ping'},false);
  if(!matches(old,incumbent)||incumbent.chrome_guard?.status!=='healthy'||!incumbent.managed_chrome?.pid)throw Error('Incumbent identity/health mismatch');
  const nodeVersion=nodeEntry?JSON.parse(await fsp.readFile(path.join(path.dirname(nodeEntry),'../package.json'),'utf8')).version:null;
  if((old.engine==='node'||next.engine==='node')&&(!nodeEntry||!fs.existsSync(nodeEntry)))throw Error('Exact previous Node release is required for rollback');
  if(old.engine==='node'&&nodeVersion!==incumbent.version)throw Error('Rollback Node runtime must exactly match the incumbent version');
  const versionChange=next.engine==='rust'?next.version!==incumbent.version:nodeVersion!==incumbent.version;
  if(versionChange&&(old.engine!=='rust'||next.engine!=='rust'))throw Error('Cross-version engine migration requires two verified Rust releases');
  if(versionChange&&next.engine==='rust'&&next.version.split('.').map(Number)[0]<incumbent.version.split('.').map(Number)[0])throw Error('Refusing major version downgrade');
  if(JSON.stringify(old)===JSON.stringify(next)&&!extensionTarget){clear=true;return {changed:false,engine:old.engine,pid:incumbent.pid};}
  const previousExtension=old.engine==='rust'?extensionSelection():null;
  if(previousExtension)await verifyRelease(previousExtension.release,previousExtension.sha256);
  const refresh=Boolean(extensionTarget);
  const refreshOwner=refresh?(refreshCapable(extensionTarget)?extensionTarget:refreshCapable(old)?old:null):null;
  if(refresh&&!refreshOwner)throw Error('Explicit Extension update requires a capable helper');
  if(!force){
   const sessions=await request({op:'list'},false);
   // Honor per-Workspace blockRuntimeRestart exemptions via restart-state.
   if(!await sessionsPermitRestart(request,sessions.session_count))throw Error('Active Sessions; refusing engine switch');
   const queue=await request({op:'queue-list'},false);
   // The automatic path must defer until Queue work is empty.
   if(!Array.isArray(queue.items)||queue.items.length)throw Error('Nonempty Queue; refusing engine switch');
  }
  // --force skips both queries, but not exclusive process ownership/integrity.
  if(!Number.isSafeInteger(incumbent.pid)||incumbent.pid<=1||Number(fs.readFileSync(lock,'utf8').trim())!==incumbent.pid)throw Error('Incumbent IPC lock identity mismatch');
  const p=await prepare(request,{force});
  prepared=p.ready===true;
  if(!p.force_fallback&&p.pid!==incumbent.pid)throw Error('Incumbent changed during prepare');
  if(p.force_fallback&&!force)throw Error('Unapproved forced daemon stop');
  if(previousExtension&&!present(extensionSelectionPath))await writeExtensionChoice(previousExtension);
  if(p.force_fallback){
   // Older daemons cannot acknowledge forced preparation. Stop the
   // authenticated managed supervisor (which drains its own child);
   // never signal an arbitrary PID or touch the Chrome PID.
   const pid=incumbent.implementation==='rust-production'?
    incumbent.supervisor_pid:incumbent.pid;
   if(!Number.isSafeInteger(pid)||pid<=1||pid===incumbent.managed_chrome.pid)
    throw Error('Unverified supervisor identity for forced cutover');
   process.kill(pid,'SIGTERM');
  }else{
   const stopped=await request({op:'upgrade-commit'},false);
   if(!stopped.stopping||stopped.pid!==incumbent.pid)throw Error('Invalid commit receipt');
  }
  committed=true;prepared=false;
  await waitVacant(incumbent.pid,incumbent.implementation==='rust-production'?incumbent.supervisor_pid:undefined);
  try{
   if(refresh)refreshExtension(refreshOwner,extensionTarget,incumbent.managed_chrome.pid);
   if(!refresh)await writeChoice(next);
   attempt=await launch(next,nodeEntry,{prepared:true});
   const ready=await awaitHealthy(next,request,incumbent.managed_chrome.pid,attempt,incumbent.managed_chrome.profile_dir);
   if(refresh)await writeExtensionChoice(extensionTarget);
   if(next.engine==='rust'){
    if(!ready.upgrade_pending)throw Error('Rust activation gate was not held');
    const r=await request({op:'upgrade-release'},false);
    if(!r.released)throw Error('Rust activation release failed');
   }
   clear=true;return {changed:!refresh,extension_updated:refresh,engine:next.engine,pid:ready.pid,chrome_pid:ready.managed_chrome.pid};
  }catch(error){
   if(attempt){
    // Signal only the child launched by this transaction; never a PID
    // read from an untrusted IPC or stale file.
    if(!attempt.exited&&attempt.child.exitCode===null&&attempt.child.signalCode===null)attempt.child.kill('SIGTERM');
    const done=await Promise.race([attempt.exit,sleep(90000,undefined,{ref:false}).then(()=>null)]);
    if(!done)throw Error('Activation child did not exit; journal retained: '+error.message);
   }
   await waitVacant();
   if(refresh){
    try{refreshExtension(refreshOwner,previousExtension,incumbent.managed_chrome.pid)}
    catch(restoreError){
     // A new candidate may be verified on disk yet fail to launch its
     // helper. The incumbent remains trusted and must own restoration.
     if(refreshOwner?.release===old.release||!refreshCapable(old))throw restoreError;
     refreshExtension(old,previousExtension,incumbent.managed_chrome.pid);
    }
   }
   await writeChoice(old);
   if(refresh)await writeExtensionChoice(previousExtension);
   const restoredAttempt=await launch(old,nodeEntry,{prepared:old.engine==='rust'});

   const restored=await awaitHealthy(old,request,incumbent.managed_chrome.pid,restoredAttempt,incumbent.managed_chrome.profile_dir);
   if(old.engine==='rust'){
    const r=await request({op:'upgrade-release'},false);
    if(!r.released)throw Error('Rollback activation release failed');
   }
   clear=true;return {changed:false,rolled_back:true,error:error.message,engine:old.engine,pid:restored.pid,chrome_pid:restored.managed_chrome.pid};
  }
 }catch(error){
  if(!committed){
   if(prepared){const r=await request({op:'upgrade-release'},false);if(!r.released)throw Error('Upgrade release failed; journal retained');}
   clear=true;
  }
  throw error;
 }finally{
  try{await fd.close();if(clear)await fsp.unlink(switchPath);}
  finally{await updater.close();if(fs.readFileSync(updaterLock,'utf8')===String(process.pid))await fsp.unlink(updaterLock);}
 }
}
