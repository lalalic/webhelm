// Persistent explicit runtime choice. Old versions are not overwritten.
// A switch journal or unresolved Rust owner receipt blocks all autostart.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {CONFIG_ROOT,RUNTIME_DIR} from './config-paths.mjs';
import {verifyRelease} from './release-integrity.mjs';
import {defaultSocket} from './core/ipc/transport.mjs';
import {activateRuntime,currentRuntimePath} from './login-guard.mjs';
import {sessionsPermitRestart,residentCount,engineReceiptPath,readEngineHandoff,transferEngineHandoff} from './core/session/engine-handoff.mjs';

const selectionPath=path.join(CONFIG_ROOT,'engine-selection.json');
const switchPath=path.join(CONFIG_ROOT,'engine-switch.lock');
const running=path.join(RUNTIME_DIR,'running-generation.json');
const abandoned=path.join(RUNTIME_DIR,'abandoned-recovery.json');
const rustHandoff=path.join(RUNTIME_DIR,'session-handoff.json');
const nodeHandoff=path.join(RUNTIME_DIR,'node-session-handoff.json');
const socket=defaultSocket(RUNTIME_DIR),lock=path.join(RUNTIME_DIR,'session-node.lock');
const nodeChoice={schema:1,engine:'node'};
function present(p){try{fs.lstatSync(p);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
function readPrivate(file){
 const st=fs.lstatSync(file);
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
 if(present(running)||present(abandoned)||present(rustHandoff)||present(path.join(RUNTIME_DIR,'crash-recovery.json')))throw Error('Unresolved Rust owner receipt; refusing automatic startup');
}
function assertDefaultLayout(){
 if(process.platform==='win32')throw Error('Native Rust engine switching is not supported on Windows');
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
function assertVacant(allowedReceipt=null){
 if(present(running)||present(abandoned)||present(path.join(RUNTIME_DIR,'crash-recovery.json'))||
    [rustHandoff,nodeHandoff].some(file=>file!==allowedReceipt&&present(file)))throw Error('Unresolved previous engine owner receipt');
 if(present(lock)||present(socket))throw Error('Previous daemon IPC or Session handoff ownership unresolved');
}
async function launch(choice,nodeEntry,{prepared=false,allowedReceipt=null}={}){
 assertDefaultLayout();assertVacant(allowedReceipt);
 if(choice.engine==='rust')await verifyRelease(choice.release,choice.sha256);
 const exe=choice.engine==='rust'?path.join(choice.release,'bin/webhelm-rust-dev'):process.execPath;
 const args=choice.engine==='rust'?['--supervise','--managed',choice.release]:[nodeEntry,'daemon'];
 const env={...process.env};
 delete env.WEBHELM_MANAGED_PREPARED;
 if(prepared)env.WEBHELM_MANAGED_PREPARED='1';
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
async function awaitHealthy(choice,request,chromePid,attempt){
 let last;
 for(let i=0;i<160;i++){
  if(attempt?.exited)throw Error("Selected daemon exited: "+JSON.stringify(attempt.exited));
  try{
   const p=await request({op:'ping'},false);
   if(matches(choice,p)&&p.chrome_guard?.status==='healthy'&&(!chromePid||p.managed_chrome?.pid===chromePid))return p;
   last=p?.chrome_guard?.status||p?.implementation;
  }catch(e){last=e.message;}
  await sleep(250);
 }
 throw Error('Selected daemon failed health verification: '+last);
}
function alive(pid){if(!pid)return false;try{process.kill(pid,0);return true;}catch(e){if(e.code==="ESRCH")return false;throw e;}}
async function waitVacant(pid,supervisorPid,allowedReceipt=null){
 for(let i=0;i<240;i++){
  if(!present(lock)&&!present(socket)&&!present(running)&&!present(abandoned)&&[rustHandoff,nodeHandoff].every(file=>file===allowedReceipt||!present(file))&&!alive(pid)&&!alive(supervisorPid)&&!present(path.join(RUNTIME_DIR,'crash-recovery.json')))return;
  await sleep(250);
 }
 throw Error('Previous daemon did not relinquish IPC/receipt; refusing takeover');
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
 const fd=await fsp.open(switchPath,'wx',0o600);
 let clear=false,attempt;
 try{
  await fd.writeFile(JSON.stringify({schema:1,pid:process.pid,operation:'start',choice})+'\n');await fd.sync();
  if(JSON.stringify(choice)!==JSON.stringify(selection()))throw Error('Engine selection changed during startup');
  attempt=await launch(choice,nodeEntry);
  const ready=await awaitHealthy(choice,request,undefined,attempt);
  clear=true;return ready;
 }catch(e){
  // Never clear an ambiguous launch journal or fall back to Node.
  if((!attempt||attempt.exited)&&!present(lock)&&!present(socket)&&!present(running))clear=true;
  throw e;
 }finally{await fd.close();if(clear)await fsp.unlink(switchPath);}
}
// Switch only a healthy quiescent incumbent. Keep a durable exclusive journal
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
 let clear=false,prepared=false,committed=false,attempt=null,oldNodeEntry=nodeEntry;
 const current=currentRuntimePath();
 let previousControl;
 try{
  previousControl=fs.existsSync(current)?fs.realpathSync(current):null;
  if(fs.existsSync(current)&&!fs.lstatSync(current).isSymbolicLink())throw Error('Unmanaged Runtime control directory');
  if(JSON.stringify(old)!==JSON.stringify(selection()))throw Error('Engine selection changed during preparation');
  await fd.writeFile(JSON.stringify({schema:1,pid:process.pid,old,next})+'\n');await fd.sync();
  const incumbent=await request({op:'ping'},false);
  if(!matches(old,incumbent)||incumbent.chrome_guard?.status!=='healthy'||!incumbent.managed_chrome?.pid)throw Error('Incumbent identity/health mismatch');
  const nodeVersion=JSON.parse(await fsp.readFile(path.join(path.dirname(nodeEntry),'../package.json'),'utf8')).version;
  if(old.engine==='node'&&incumbent.release_root){
   oldNodeEntry=path.join(incumbent.release_root,'runtime/node-daemon.mjs');
   const oldPkg=JSON.parse(await fsp.readFile(path.join(incumbent.release_root,'package.json'),'utf8'));
   if(oldPkg.version!==incumbent.version||!fs.existsSync(oldNodeEntry))throw Error('Exact incumbent Node entry unavailable');
  }
  if(nodeVersion!==incumbent.version||(next.engine==='rust'&&next.version!==incumbent.version))throw Error('Only same-version engine switch is supported; Extension upgrade is a separate gate');
  if(JSON.stringify(old)===JSON.stringify(next)){clear=true;return {changed:false,engine:old.engine,pid:incumbent.pid};}
  const sessions=await request({op:'list'},false);
  if(!await sessionsPermitRestart(request,sessions.session_count))throw Error('Blocking Sessions; refusing engine switch');
  const queue=await request({op:'queue-list'},false);
  // First production selector intentionally refuses active or pending
  // delivery work. Upgrade protocol separately supports durable pending.
  if(!Array.isArray(queue.items)||queue.items.length)throw Error('Nonempty Queue; refusing engine switch');
  if(!Number.isSafeInteger(incumbent.pid)||incumbent.pid<=1||Number(fs.readFileSync(lock,'utf8').trim())!==incumbent.pid)throw Error('Incumbent IPC lock identity mismatch');
  const p=await prepare(request);prepared=true;
  if(p.pid!==incumbent.pid)throw Error('Incumbent changed during prepare');
  const count=residentCount(p,old.engine);
  // main supports preserving resident Sessions when migrating to Node.
  // The reverse path with residents needs independent native acceptance.
  if(count&&next.engine!=='node')throw Error('Resident migration to Rust has not been validated');
  const handoffOptions={runtime:RUNTIME_DIR,configRoot:CONFIG_ROOT,chrome:incumbent.managed_chrome,count};
  const preparedReceipt=count?readEngineHandoff({...handoffOptions,engine:old.engine}):null;
  // Once commit is sent its outcome can be ambiguous. Keep the journal
  // instead of reopening admission or starting a second owner on timeout.
  committed=true;prepared=false;
  const stopped=await request({op:'upgrade-commit'},false);
  if(!stopped.stopping||stopped.pid!==incumbent.pid)throw Error('Invalid commit receipt; engine switch journal retained');
  await waitVacant(incumbent.pid,incumbent.implementation==='rust-production'?incumbent.supervisor_pid:undefined,preparedReceipt?.file);
  const allowedReceipt=count?engineReceiptPath(RUNTIME_DIR,next.engine):null;
  if(count)transferEngineHandoff({...handoffOptions,from:old.engine,to:next.engine,expectedRaw:preparedReceipt.raw});
  try{
   await writeChoice(next);
   attempt=await launch(next,nodeEntry,{prepared:true,allowedReceipt});
   const ready=await awaitHealthy(next,request,incumbent.managed_chrome.pid,attempt);
   if(!ready.upgrade_pending||ready.session_count!==count)throw Error('Target activation or resident handoff not verified');
   if(next.engine==='node'&&ready.release_root!==path.dirname(path.dirname(nodeEntry)))throw Error('Node release identity mismatch');
   if(count&&present(allowedReceipt))throw Error('Target has not consumed the resident receipt');
   const root=next.engine==='rust'?next.release:path.dirname(path.dirname(nodeEntry));
   activateRuntime(root);
   const r=await request({op:'upgrade-release'},false);
   if(!r.released)throw Error('Target activation release failed');
   clear=true;return {changed:true,engine:next.engine,pid:ready.pid,chrome_pid:ready.managed_chrome.pid,control_root:root,resident_sessions:count};
  }catch(error){
   // A candidate may already have adopted live resident Tabs. Never stop
   // it or replay a receipt after an ambiguous activation.
   if(count)throw Error('Resident migration requires recovery; switch journal retained: '+error.message);
   if(attempt){
    // Signal only the child launched by this transaction; never a PID
    // read from an untrusted IPC or stale file.
    if(!attempt.exited&&attempt.child.exitCode===null&&attempt.child.signalCode===null)attempt.child.kill('SIGTERM');
    const done=await Promise.race([attempt.exit,sleep(90000,undefined,{ref:false}).then(()=>null)]);
    if(!done)throw Error('Activation child did not exit; journal retained: '+error.message);
   }
   await waitVacant();
   await writeChoice(old);
   if(previousControl)activateRuntime(previousControl);
   else if(fs.existsSync(current))fs.unlinkSync(current);
   const restoredAttempt=await launch(old,oldNodeEntry);
   const restored=await awaitHealthy(old,request,incumbent.managed_chrome.pid,restoredAttempt);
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
