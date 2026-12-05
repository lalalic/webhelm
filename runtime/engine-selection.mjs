// Persistent explicit runtime choice. Old versions are not overwritten.
// A switch journal or unresolved Rust owner receipt blocks all autostart.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {spawn,execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {CONFIG_ROOT,RUNTIME_DIR} from './config-paths.mjs';
import {ensurePrivateWindowsDir,verifyPrivateWindowsPath} from './windows-security.mjs';
import {releaseNode} from './device-node.mjs';
import {verifyRelease} from './release-integrity.mjs';

const selectionPath=path.join(CONFIG_ROOT,'engine-selection.json');
const switchPath=path.join(CONFIG_ROOT,'engine-switch.lock');
const running=path.join(RUNTIME_DIR,'running-generation.json');
const abandoned=path.join(RUNTIME_DIR,'abandoned-recovery.json');
const socket=path.join(RUNTIME_DIR,'session-node.sock'),lock=path.join(RUNTIME_DIR,'session-node.lock');
const nodeChoice={schema:1,engine:'node'};
function present(p){try{fs.lstatSync(p);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
function readPrivate(file){
 const st=fs.lstatSync(file);
 if(process.platform==='win32')verifyPrivateWindowsPath(file,false);
 if(!st.isFile()||(process.platform!=='win32'&&(st.uid!==process.getuid()||(st.mode&0o077)!==0))||st.size>16384)throw Error('Invalid private engine receipt: '+file);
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
async function launch(choice,nodeEntry,{prepared=false,upgradeExtension=false,coldRecovery=false}={}){
 assertDefaultLayout();
 if(!coldRecovery)assertVacant();
 else if(choice.engine!=='rust'||!present(running)||present(abandoned)||present(path.join(RUNTIME_DIR,'crash-recovery.json')))throw Error('Unresolved Rust owner receipt; refusing cold recovery');
 if(choice.engine==='rust')await verifyRelease(choice.release,choice.sha256);
 const exe=choice.engine==='rust'?path.join(choice.release,process.platform==='win32'?'bin/webhelm-rust-dev.exe':'bin/webhelm-rust-dev'):process.execPath;
 const args=choice.engine==='rust'?['--supervise','--managed',choice.release]:[nodeEntry,'daemon'];
 const env={...process.env};
 delete env.WEBHELM_MANAGED_NODE;
 if(choice.engine==='rust')env.WEBHELM_MANAGED_NODE=releaseNode(choice.release);
 delete env.WEBHELM_MANAGED_PREPARED;
 delete env.WEBHELM_MANAGED_COLD_RECOVERY;
 if(coldRecovery)env.WEBHELM_MANAGED_COLD_RECOVERY="1";
 delete env.WEBHELM_MANAGED_UPGRADE_EXTENSION;
 if(upgradeExtension&&choice.engine==='rust')env.WEBHELM_MANAGED_UPGRADE_EXTENSION='1';
 if(upgradeExtension&&choice.engine==='node'){env.WEBHELM_SOURCE_MODE='0';delete env.WEBHELM_EXTENSION_HOME;}
 if(prepared&&choice.engine==='rust')env.WEBHELM_MANAGED_PREPARED='1';
 const log=fs.openSync(path.join(RUNTIME_DIR,'session-node.log'),'a',0o600);
 let child;
 try{child=spawn(exe,args,{detached:true,stdio:['ignore',log,log],env,windowsHide:true});}finally{fs.closeSync(log);}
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
// If a failed version-changing candidate has already replaced Chrome,
 // restore the previous version by cold-launching on the same Profile.
 // Never signal an unverified process, or start with ambiguous ownership.
async function resetUpgradeBrowser(incumbent){
 const file=path.join(CONFIG_ROOT,'managed-chrome.json');
 const state=JSON.parse(await fsp.readFile(file,'utf8'));
 const profile=incumbent.managed_chrome.profile_dir;
 if(state.profile_dir!==profile||!Number.isSafeInteger(state.pid)||state.pid<=1||
   !Number.isInteger(state.port)||state.port<1||state.port>65535)throw Error('Rollback Chrome identity mismatch');
 if(state.pid===incumbent.managed_chrome.pid&&alive(state.pid))return false;
 if(alive(state.pid)){
  const cmd=execFileSync('ps',['-p',String(state.pid),'-o','command='],{encoding:'utf8',timeout:5000});
  if(!/chrome/i.test(cmd)||!cmd.includes('--user-data-dir='+profile)||!cmd.includes('--remote-debugging-port='+state.port))throw Error('Rollback Chrome process identity mismatch');
  execFileSync(process.platform==='darwin'?'/usr/sbin/lsof':'lsof',['-nP','-a','-p',String(state.pid),'-iTCP:'+state.port,'-sTCP:LISTEN'],{timeout:5000,stdio:'ignore'});
  process.kill(state.pid,'SIGTERM');
 }
 for(let i=0;i<100;i++){
  const ps=execFileSync('ps',['-axo','stat=,command='],{encoding:'utf8',timeout:5000});
  if(!alive(state.pid)&&!ps.split('\n').some(l=>!l.trimStart().startsWith('Z')&&l.includes('--user-data-dir='+profile)))return true;
  await sleep(200);
 }
 throw Error('Rollback Chrome did not relinquish original Profile');
}
async function prepare(request){
 for(let i=0;i<80;i++){
  const r=await request({op:'upgrade-prepare'},false);
  if(r.ready)return r;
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
 if(previous&&process.platform==='win32')throw Error('Unresolved Windows owner receipt; refusing automatic recovery');
 if(previous){
  if(previous.schema!==1||previous.mode!=='managed'||[previous.pid,previous.supervisor_pid,previous.chrome?.pid].some(p=>!Number.isSafeInteger(p)||p<=1||alive(p)))throw Error('Unresolved Rust owner receipt; previous process is live or invalid');
  if(present(abandoned)||present(path.join(RUNTIME_DIR,'crash-recovery.json')))throw Error('Unresolved Rust owner receipt; recovery already pending');
 }else assertVacant();
 const fd=await fsp.open(switchPath,'wx',0o600);
 let clear=false,attempt;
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
 if(process.platform==='win32'){ensurePrivateWindowsDir(CONFIG_ROOT);ensurePrivateWindowsDir(RUNTIME_DIR);}
 else await fsp.mkdir(RUNTIME_DIR,{recursive:true,mode:0o700});
 const fd=await fsp.open(switchPath,'wx',0o600);
 let clear=false,attempt;
 try{
  if(present(selectionPath))throw Error('Engine already selected; use upgrade');
  assertVacant();
  await fd.writeFile(JSON.stringify({schema:1,pid:process.pid,operation:'install',next})+'\n');await fd.sync();
  await fsp.mkdir(path.join(path.dirname(path.dirname(CONFIG_ROOT)),'.local','webhelm','chrome'),{recursive:true,mode:0o700});
  const stateFile=path.join(CONFIG_ROOT,'managed-chrome.json');
  let upgradeExtension=false;
  if(present(stateFile)){
   const state=JSON.parse(await fsp.readFile(stateFile,'utf8'));
   if(alive(state.pid)){
    if(process.platform==='win32')throw Error('Windows first installation cannot adopt an existing Chrome; explicit verified migration required');
    const installed=JSON.parse(await fsp.readFile(path.join(path.dirname(path.dirname(CONFIG_ROOT)),'.local/webhelm/extension/manifest.json'),'utf8')).version;
    upgradeExtension=installed!==next.version;
   }
  }
  await writeChoice(next);
  attempt=await launch(next,null,{prepared:upgradeExtension,upgradeExtension});
  const ready=await awaitHealthy(next,request,undefined,attempt);
  if(upgradeExtension){
   if(!ready.upgrade_pending)throw Error('Rust installation gate not held');
   if(!(await request({op:'upgrade-release'},false)).released)throw Error('Installation release failed');
  }
  clear=true;return {changed:true,engine:'rust',pid:ready.pid,chrome_pid:ready.managed_chrome.pid};
 }catch(e){
  if((!attempt||attempt.exited)&&!present(lock)&&!present(socket)&&!present(running)&&!present(abandoned)&&!present(path.join(RUNTIME_DIR,'crash-recovery.json'))){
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
export async function switchEngine(next,{request,nodeEntry}){
 assertDefaultLayout();validateChoice(next);
 if(next.engine==='rust')await verifyRelease(next.release,next.sha256);
 const old=selection();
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
  await fd.writeFile(JSON.stringify({schema:1,pid:process.pid,old,next})+'\n');await fd.sync();
  const incumbent=await request({op:'ping'},false);
  if(!matches(old,incumbent)||incumbent.chrome_guard?.status!=='healthy'||!incumbent.managed_chrome?.pid)throw Error('Incumbent identity/health mismatch');
  const nodeVersion=nodeEntry?JSON.parse(await fsp.readFile(path.join(path.dirname(nodeEntry),'../package.json'),'utf8')).version:null;
  if((old.engine==='node'||next.engine==='node')&&(!nodeEntry||!fs.existsSync(nodeEntry)))throw Error('Exact previous Node release is required for rollback');
  if(old.engine==='node'&&nodeVersion!==incumbent.version)throw Error('Rollback Node runtime must exactly match the incumbent version');
  const versionChange=next.engine==='rust'?next.version!==incumbent.version:nodeVersion!==incumbent.version;
  if(process.platform==='win32'&&versionChange)throw Error('Windows cross-version rollback is not yet verified; keep the current Runtime');
  if(versionChange&&next.engine==='node')throw Error('Use the archived legacy release for an explicit operator rollback');
  if(versionChange&&next.engine==='rust'&&next.version.split('.').map(Number)[0]<incumbent.version.split('.').map(Number)[0])throw Error('Refusing major version downgrade');
  if(JSON.stringify(old)===JSON.stringify(next)){clear=true;return {changed:false,engine:old.engine,pid:incumbent.pid};}
  const sessions=await request({op:'list'},false);
  if(sessions.session_count!==0)throw Error('Active Sessions; refusing engine switch');
  const queue=await request({op:'queue-list'},false);
  // First production selector intentionally refuses active or pending
  // delivery work. Upgrade protocol separately supports durable pending.
  if(!Array.isArray(queue.items)||queue.items.length)throw Error('Nonempty Queue; refusing engine switch');
  if(!Number.isSafeInteger(incumbent.pid)||incumbent.pid<=1||(process.platform==='win32'?readPrivate(lock).pid:Number(fs.readFileSync(lock,'utf8').trim()))!==incumbent.pid)throw Error('Incumbent IPC lock identity mismatch');
  const p=await prepare(request);prepared=true;
  if(p.pid!==incumbent.pid)throw Error('Incumbent changed during prepare');
  const stopped=await request({op:'upgrade-commit'},false);
  if(!stopped.stopping||stopped.pid!==incumbent.pid)throw Error('Invalid commit receipt');
  committed=true;prepared=false;
  await waitVacant(incumbent.pid,incumbent.implementation==='rust-production'?incumbent.supervisor_pid:undefined);
  try{
   await writeChoice(next);
   attempt=await launch(next,nodeEntry,{prepared:true,upgradeExtension:versionChange});
   const ready=await awaitHealthy(next,request,versionChange?undefined:incumbent.managed_chrome.pid,attempt,incumbent.managed_chrome.profile_dir);
   if(next.engine==='rust'){
    if(!ready.upgrade_pending)throw Error('Rust activation gate was not held');
    const r=await request({op:'upgrade-release'},false);
    if(!r.released)throw Error('Rust activation release failed');
   }
   clear=true;return {changed:true,engine:next.engine,pid:ready.pid,chrome_pid:ready.managed_chrome.pid};
  }catch(error){
   if(attempt){
    // Signal only the child launched by this transaction; never a PID
    // read from an untrusted IPC or stale file.
    if(!attempt.exited&&attempt.child.exitCode===null&&attempt.child.signalCode===null)attempt.child.kill('SIGTERM');
    const done=await Promise.race([attempt.exit,sleep(90000,undefined,{ref:false}).then(()=>null)]);
    if(!done)throw Error('Activation child did not exit; journal retained: '+error.message);
   }
   await waitVacant();
   const coldRollback=versionChange?await resetUpgradeBrowser(incumbent):false;
   await writeChoice(old);
   const restoredAttempt=await launch(old,nodeEntry,{prepared:versionChange&&!coldRollback&&old.engine==='rust',upgradeExtension:versionChange&&!coldRollback});

   const restored=await awaitHealthy(old,request,versionChange?undefined:incumbent.managed_chrome.pid,restoredAttempt,incumbent.managed_chrome.profile_dir);
   if(versionChange&&!coldRollback&&old.engine==='rust'){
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
