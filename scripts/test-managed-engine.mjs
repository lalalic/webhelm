import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {execFileSync,execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {once} from 'node:events';
const root=fileURLToPath(new URL('../',import.meta.url));
const [release,digest]=process.argv.slice(2);
assert.ok(release&&digest,'Usage: test-managed-engine.mjs RELEASE SHA256');
const home=await fs.realpath(await fs.mkdtemp('/tmp/wh-v3-managed-'));
process.env.HOME=home;
for(const k of Object.keys(process.env))if(k.startsWith('WEBHELM_')||k==='BU_CDP_URL')delete process.env[k];
process.env.WEBHELM_STATS_DISABLED='1';
process.env.WEBHELM_MANAGED_HEADLESS='1';
const config=path.join(home,'.config/webhelm'),runtime=path.join(config,'runtime');
const local=path.join(home,'.local/webhelm'),profile=path.join(local,'chrome');
await fs.mkdir(runtime,{recursive:true,mode:0o700});
await fs.cp(path.join(root,'crates/core/tests/fixtures/policy-platforms'),path.join(local,'platforms'),{recursive:true});
const site=path.join(home,'storage.html');await fs.writeFile(site,'<title>3.0 managed fixture</title>');
const url=pathToFileURL(site).href;
const {request,ensureDaemon}=await import('../runtime/core/ipc/client.mjs');
const {candidate,installSelected,switchEngine,selection}=await import('../runtime/engine-selection.mjs');
const {sealRelease}=await import('../runtime/release-integrity.mjs');
const {installControlPlane}=await import('../runtime/auto-update.mjs');
const call=(op,args={})=>request({op,...args},false);
const wait=async(fn,label,ms=40000)=>{
 const end=Date.now()+ms;let last;
 while(Date.now()<end){try{const v=await fn();if(v)return v;}catch(e){last=e.message;}await sleep(150);}
 throw Error(label+': '+(last||'timeout'));
};
async function cleanStop(){
 const p=await call('ping');
 await wait(async()=>{const r=await call('upgrade-prepare');return r.ready?r:null;},'prepare');
 await call('upgrade-commit');
 await wait(async()=>{
  for(const name of ['session-node.lock','session-node.sock','running-generation.json','crash-recovery.json']){
   try{await fs.lstat(path.join(runtime,name));return false;}catch(e){if(e.code!=='ENOENT')throw e;}
  }
  try{process.kill(p.supervisor_pid,0);return false;}catch(e){return e.code==='ESRCH';}
 },'clean stop');
}
async function proof(storage){
 const s=await call('start',{url});
 try{
  const code=storage?'await wait_for_load();\nawait js("localStorage.setItem(\'v3\',\'retained\');localStorage.getItem(\'v3\')")':'await wait_for_load();\nawait js("localStorage.getItem(\'v3\')")';
  return (await call('exec',{session_id:s.session_id,code})).value;
 }finally{await call('stop',{session_id:s.session_id});}
}
function profileProcesses(){
 return execFileSync('ps',['-axo','stat=,command='],{encoding:'utf8'}).split('\n').filter(l=>!l.trimStart().startsWith('Z')&&l.includes('--user-data-dir='+profile));
}
async function killBrowser(signal){
 const state=JSON.parse(await fs.readFile(path.join(config,'managed-chrome.json'),'utf8'));
 if(state.profile_dir!==profile)throw Error('Fixture Profile mismatch');
 const cmd=execFileSync('ps',['-p',String(state.pid),'-o','command='],{encoding:'utf8'});
 if(!cmd.includes('--user-data-dir='+profile)||!cmd.includes('--remote-debugging-port='+state.port))throw Error('Fixture PID mismatch');
 process.kill(state.pid,signal);await wait(()=>!profileProcesses().length,'Chrome Profile stopped');
}
let pass=false;
try{
 const choice=await candidate(release,digest);
 assert.equal(selection().engine,'node');
 const installed=await installSelected(choice,request);
 assert.equal(installed.engine,'rust');
 const first=await call('ping');assert.equal(first.version,'3.0.0');
 assert.equal(first.managed_chrome.profile_dir,profile);
 const control=installControlPlane(choice,{home,apply:false});
 const plist=JSON.parse(execFileSync('plutil',['-convert','json','-o','-',control.login_guard.path],{encoding:'utf8'}));
 const guard=async()=>JSON.parse((await promisify(execFile)(plist.ProgramArguments[0],plist.ProgramArguments.slice(1),{env:{...process.env,...plist.EnvironmentVariables},timeout:120000})).stdout);
 assert.equal((await guard()).implementation,'rust-production');
 assert.equal(await proof(true),'retained');
 // Candidate is a different immutable release with exactly the same version.
 const other=path.join(home,'other-release');
 await fs.cp(release,other,{recursive:true});await fs.unlink(path.join(other,'release-integrity.json'));
 await fs.appendFile(path.join(other,'README.md'),'\n# fixture revision\n');
 const sealed=await sealRelease(other);
 const next=await candidate(other,sealed.sha256);
 const result=await switchEngine(next,{request,nodeEntry:null});
 assert.equal(result.changed,true);
 assert.equal(result.chrome_pid,first.managed_chrome.pid);
 assert.equal((await ensureDaemon()).release_root,next.release);
 const beforeCrash=await call('ping');
 const child=await call('start',{url:'data:text/html,<title>Crash</title>'});
 const stuck=call('exec',{session_id:child.session_id,code:'while(true){}'}).catch(e=>({error:e.message}));
 await sleep(500);
 process.kill(beforeCrash.pid,'SIGKILL');
 const recovered=await wait(async()=>{const p=await call('ping');return p.pid!==beforeCrash.pid&&p.chrome_guard?.status==='healthy'?p:null;},'Core crash recovery');
 assert.equal(recovered.supervisor_pid,beforeCrash.supervisor_pid);
 assert.equal(recovered.managed_chrome.pid,first.managed_chrome.pid);
 assert.ok((await stuck).error);
 assert.equal((await call('list')).session_count,0);
 assert.equal(await proof(false),'retained');
 // Supervisor loss is independent of Core and Chrome.
 process.kill(recovered.supervisor_pid,'SIGKILL');
 await wait(async()=>{try{await fs.lstat(path.join(runtime,'session-node.lock'));return false;}catch(e){return e.code==='ENOENT';}},'Supervisor loss drain');
 assert.equal((await guard()).implementation,'rust-production');
 const restored=await call('ping');
 assert.notEqual(restored.supervisor_pid,recovered.supervisor_pid);
 assert.equal(restored.managed_chrome.pid,first.managed_chrome.pid);
 await cleanStop();await killBrowser('SIGTERM');
 assert.equal((await guard()).chrome_guard.status,'healthy');
 const cold=await call('ping');
 assert.notEqual(cold.managed_chrome.pid,first.managed_chrome.pid);
 assert.equal(await proof(false),'retained');
 assert.equal((await call('list')).session_count,0);
 assert.equal((await call('queue-list')).items.length,0);
 // Reproduce Worknode: supervisor, Core/worker group and independent
 // Chrome all gone, leaving stale IPC and the original Profile.
 const old=await call('ping');
 const oldReceipt=JSON.parse(await fs.readFile(path.join(runtime,'running-generation.json'),'utf8'));
 assert.equal(oldReceipt.pid,old.pid);
 const group=execFileSync('ps',['-p',String(old.pid),'-o','pgid='],{encoding:'utf8'}).trim();
 assert.equal(Number(group),old.pid);
 process.kill(old.pid,'SIGSTOP');
 process.kill(old.supervisor_pid,'SIGKILL');
 process.kill(-old.pid,'SIGKILL');
 await killBrowser('SIGKILL');
 await wait(()=>{
  for(const pid of [old.pid,old.supervisor_pid,old.managed_chrome.pid]){
   try{process.kill(pid,0);return false;}catch(e){if(e.code!=='ESRCH')throw e;}
  }
  return true;
 },'all recorded processes gone');
 assert.equal(JSON.parse(await fs.readFile(path.join(runtime,'running-generation.json'),'utf8')).pid,old.pid);
 const coldRecovered=await guard();
 assert.equal(coldRecovered.implementation,'rust-production');
 assert.equal(coldRecovered.chrome_guard.status,'healthy');
 const fresh=await call('ping');
 assert.notEqual(fresh.pid,old.pid);assert.notEqual(fresh.managed_chrome.pid,old.managed_chrome.pid);
 assert.equal(fresh.managed_chrome.profile_dir,profile);
 assert.equal(await proof(false),'retained');
 assert.equal((await call('list')).session_count,0);
 const archives=(await fs.readdir(runtime)).filter(n=>n.startsWith('abandoned-owner-'+old.pid+'-'));
 assert.equal(archives.length,1);
 assert.equal(JSON.parse(await fs.readFile(path.join(runtime,archives[0],'running-generation.json'),'utf8')).pid,old.pid);
 await assert.rejects(fs.lstat(path.join(runtime,'abandoned-recovery.json')),e=>e.code==='ENOENT');
 await assert.rejects(fs.lstat(path.join(config,'engine-switch.lock')),e=>e.code==='ENOENT');
 console.log('ABANDONED_OWNER_REAL_RECOVERY_PASS',JSON.stringify({old_core:old.pid,new_core:fresh.pid,old_chrome:old.managed_chrome.pid,new_chrome:fresh.managed_chrome.pid,storage_retained:true,archived:true}));
 console.log('V3_MANAGED_INSTALL_RECOVERY_PASS',JSON.stringify({fresh_install:true,engine_switch:true,core_recovery:true,supervisor_loss:true,cold_start:true,profile_retained:true,chrome_pid:cold.managed_chrome.pid}));
 pass=true;
}finally{
 try{const p=await call('ping');if(p.ok){await call('stop-all');await cleanStop();}}catch(e){pass=false;console.error('Daemon cleanup',e.message);}
 try{if(profileProcesses().length)await killBrowser('SIGTERM');}catch(e){pass=false;console.error('Chrome cleanup',e.message);}
 if(pass)await fs.rm(home,{recursive:true,force:true});
 else{console.error('Fixture evidence',home);process.exitCode=1;}
}
