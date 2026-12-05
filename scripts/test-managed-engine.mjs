// Actual Node -> Rust -> Node engine switch in a disposable HOME.
// The real production home and its Chrome are never used.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import {spawn,execFileSync,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {once} from 'node:events';

const root=fileURLToPath(new URL('../',import.meta.url));
const [release,digest]=process.argv.slice(2);
assert.ok(release&&digest,'Usage: test-managed-engine.mjs RELEASE SHA256');
const scratch=await fs.realpath(await fs.mkdtemp('/tmp/wh-managed-'));
process.env.HOME=scratch;
for(const k of ['WEBHELM_RUNTIME_DIR','WEBHELM_SOCKET','WEBHELM_LOCK','WEBHELM_CDP_URL','WEBHELM_CONFIG_ROOT','WEBHELM_LOCAL_ROOT','WEBHELM_PLATFORM_DIR','WEBHELM_ACTIONS_HOME','WEBHELM_PACKS_HOME','WEBHELM_RUST_ONLY','BU_CDP_URL','WEBHELM_MANAGED_PREPARED','WEBHELM_QUEUE_PAUSED'])delete process.env[k];
process.env.WEBHELM_STATS_DISABLED='1';
process.env.WEBHELM_MANAGED_HEADLESS='1';
const config=path.join(scratch,'.config/webhelm'),runtime=path.join(config,'runtime');
const local=path.join(scratch,'.local/webhelm'),profile=path.join(local,'chrome');
await fs.mkdir(runtime,{recursive:true,mode:0o700});
await fs.mkdir(profile,{recursive:true,mode:0o700});
await fs.cp(path.join(root,'crates/core/tests/fixtures/policy-platforms'),path.join(local,'platforms'),{recursive:true});
const chromePath=process.env.WEBHELM_TEST_CHROME||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const server=net.createServer();
await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
const port=server.address().port;await new Promise(resolve=>server.close(resolve));
const chrome=spawn(chromePath,[`--user-data-dir=${profile}`,`--remote-debugging-port=${port}`,'--headless=new','--enable-features=WebMCP','--disable-gpu','--no-first-run','--no-default-browser-check','about:blank'],{stdio:'ignore'});
const chromeDone=once(chrome,'exit');
const {request,ensureDaemon}=await import('../runtime/core/ipc/client.mjs');
const {candidate,selection,switchEngine}=await import('../runtime/engine-selection.mjs');
const {sealRelease}=await import('../runtime/release-integrity.mjs');
const {stageRuntimeForLoginGuard,activateRuntime,installLoginGuard,installRuntimeUpdate,currentRuntimePath}=await import('../runtime/login-guard.mjs');
const staged=stageRuntimeForLoginGuard({home:scratch,source:root});
activateRuntime(staged.path,{home:scratch});
const stagedCli=path.join(currentRuntimePath(scratch),'bin/webhelm.mjs');
const guard=installLoginGuard({home:scratch,platform:'darwin',apply:false,cliPath:stagedCli,nodePath:process.execPath});
assert.equal(guard.status,'staged');
const update=installRuntimeUpdate({home:scratch,platform:'darwin',apply:false,cliPath:stagedCli,nodePath:process.execPath});
assert.equal(update.status,'staged');
// Parse the actual generated LaunchAgent, but never bootstrap a fixture
// with the real production launchd label into the user's GUI domain.
const plist=JSON.parse(execFileSync('plutil',['-convert','json','-o','-',guard.path],{encoding:'utf8'}));
assert.deepEqual(plist.ProgramArguments,[process.execPath,stagedCli,'ensure']);
const runCli=async(args,{program=process.execPath,env=process.env}={})=>{
 const {stdout}=await promisify(execFile)(program,args,{env,timeout:120000,maxBuffer:1024*1024});
 return JSON.parse(stdout);
};
const cli=(...args)=>runCli([stagedCli,...args]);
const guardRun=()=>runCli(plist.ProgramArguments.slice(1),{program:plist.ProgramArguments[0],env:{...process.env,...plist.EnvironmentVariables}});
assert.equal((await cli('engine','status')).engine,'node');
await assert.rejects(cli('engine','switch','node'),/--confirm/);
const nodeEntry=path.join(root,'runtime/node-daemon.mjs');
const call=(op,fields={})=>request({op,...fields},false);
const wait=async(fn,label,ms=35000)=>{
 const deadline=Date.now()+ms;let last;
 while(Date.now()<deadline){try{const v=await fn();if(v)return v;}catch(e){last=e.message;}await sleep(150);}
 throw Error(label+': '+(last||'timeout'));
};
const ready=async(engine)=>wait(async()=>{
 const p=await call('ping');
 return p.chrome_guard?.status==='healthy'&&((engine==='rust')===(p.implementation==='rust-production'))?p:null;
},'daemon healthy '+engine);
const siteFile=path.join(scratch,'cold-fixture.html');
await fs.writeFile(siteFile,'<title>Cold startup proof</title>');
const siteUrl=pathToFileURL(siteFile).href;
let coldPid;
let success=false;
try{
 await wait(async()=>{const r=await fetch(`http://127.0.0.1:${port}/json/version`);return r.ok;},'Chrome ready');
 await fs.writeFile(path.join(config,'managed-chrome.json'),JSON.stringify({pid:chrome.pid,port,profile_dir:profile,chrome_path:chromePath}),{mode:0o600});
 const first=await ensureDaemon();assert.ok(first.ok);
 const incumbent=await ready('node');assert.equal(incumbent.managed_chrome.pid,chrome.pid);
 const oldWallet=await call('credits-status');
 const db=new DatabaseSync(path.join(config,'credits.sqlite3'));db.prepare('UPDATE wallet SET balance=3').run();db.close();
 const wallet=await call('credits-status');assert.equal(wallet.balance,3);
 const cfg={idempotency_key:'before-switch',message:'cancelled',group:'same',ready_file:path.join(scratch,'not-ready'),output_file:path.join(scratch,'proof.jsonl'),mergeable:false};
 const a=await call('queue-enqueue',{platform:'proof',queue:'delivery',config:cfg});
 // Cancel only after confirming the durable record exists.
 await call('queue-cancel',{queue_id:a.queue_id});
 await wait(async()=>!(await call('queue-list')).items.length,'empty queue');
 const s=await call('start',{url:'data:text/html,<title>Managed fixture</title>'});
 const sid=s.session_id;
 const choice=await candidate(release,digest);
 await assert.rejects(switchEngine(choice,{request,nodeEntry}),/Active Sessions/);
 await call('stop',{session_id:sid});
 const stageReceipt=await cli('engine','stage',release,digest);
 assert.equal(stageReceipt.sha256,digest);
 const result=await cli('engine','switch','rust',stageReceipt.path,digest,'--confirm');
 console.log('SWITCH_TO_RUST',JSON.stringify(result));
 assert.equal(result.engine,'rust');assert.equal(result.changed,true);
 assert.equal(selection().release,stageReceipt.path);
 assert.equal((await ensureDaemon()).implementation,'rust-production');
 const cliStatus=await cli('status');
 assert.equal(cliStatus.implementation,'rust-production');
 assert.equal(cliStatus.release_root,stageReceipt.path);
 const guardReceipt=await guardRun();
 assert.equal(guardReceipt.implementation,'rust-production');
 assert.equal(guardReceipt.chrome_guard.status,'healthy');
 const deferred=await cli('upgrade');
 assert.equal(deferred.reason,'rust_runtime_requires_verified_bundle');
 console.log('STAGED_CLI_AND_LOGIN_GUARD',JSON.stringify({engine:cliStatus.implementation,guard:guardReceipt.chrome_guard.status,update:deferred.reason}));
 assert.equal((await call('ping')).managed_chrome.pid,chrome.pid);
 const same=await call('queue-enqueue',{platform:'proof',queue:'delivery',config:cfg});
 assert.equal(same.queue_id,a.queue_id);
 assert.equal((await call('credits-status')).balance,3);
 assert.equal((await call('queue-receipt',{queue_id:a.queue_id})).state,'CANCELLED');
 const paid=await call('platform-run',{platform:'proof',action:'paid-success',auto_session:true,url:'data:text/html,<title>Paid fixture</title>',config:{}});
 assert.equal(paid.result.ok,true,JSON.stringify(paid));assert.equal(paid.result.credits.charged,1);
 const readyFile=path.join(scratch,'ready');await fs.writeFile(readyFile,'ready');
 const b=await call('queue-enqueue',{platform:'proof',queue:'delivery',config:{...cfg,idempotency_key:'after-switch',message:'Rust',ready_file:readyFile}});
 await wait(async()=>{const r=await call('queue-receipt',{queue_id:b.queue_id});return r.state==='SENT'?r:null;},'Rust queue send');
 assert.equal(JSON.parse((await fs.readFile(cfg.output_file,'utf8')).trim()).message,'Rust');
 // Inject a real Core crash while an Action Worker is CPU-bound.
 const crashSession=await call('start',{url:'data:text/html,<title>Crash fixture</title>'});
 const stale=crashSession.session_id;
 const oldCore=await call('ping');
 assert.ok(oldCore.supervisor_pid>1);
 assert.notEqual(oldCore.supervisor_pid,oldCore.pid);
 const competing=spawn(path.join(release,'bin/webhelm-rust-dev'),['--supervise','--managed',release],{stdio:'ignore'});
 const [competingCode]=await once(competing,'exit');
 assert.notEqual(competingCode,0,'Second supervisor must not acquire managed ownership');
 assert.equal((await call('ping')).pid,oldCore.pid);
 const workerRun=call('exec',{session_id:stale,code:'await Promise.resolve();\nwhile(true){}'}).catch(e=>({error:e.message}));
 const workers=pid=>execFileSync('ps',['-axo','pid=,pgid=,stat=,command='],{encoding:'utf8'}).split('\n').filter(line=>{
  const f=line.trim().split(/\s+/);
  return Number(f[1])===pid&&!f[2]?.startsWith('Z')&&/action-worker\/session-process\.mjs|service-worker\/bridge\.mjs/.test(line);
 });
 await wait(()=>workers(oldCore.pid).length===2,'actual worker and policy');
 process.kill(oldCore.pid,'SIGKILL');
 const recovered=await wait(async()=>{
  const p=await call('ping');
  return p.implementation==='rust-production'&&p.pid!==oldCore.pid&&p.chrome_guard?.status==='healthy'?p:null;
 },'managed supervisor crash recovery',30000);
 assert.equal(recovered.supervisor_pid,oldCore.supervisor_pid);
 assert.equal(recovered.managed_chrome.pid,chrome.pid);
 assert.equal(workers(oldCore.pid).length,0);
 assert.ok((await workerRun).error);
 assert.equal((await call('list')).session_count,0);
 await assert.rejects(call('heartbeat',{session_id:stale}),/unknown session_id/);
 assert.equal((await call('credits-status')).balance,2);
 assert.equal((await call('queue-receipt',{queue_id:b.queue_id})).state,'SENT');
 const fresh=await call('start',{url:'data:text/html,<title>Recovered fixture</title>'});
 try{assert.equal((await call('exec',{session_id:fresh.session_id,code:'await wait_for_load();\nawait title()'})).value,'Recovered fixture');}
 finally{await call('stop',{session_id:fresh.session_id});}
 console.log('MANAGED_SUPERVISOR_RECOVERY',JSON.stringify({old_core:oldCore.pid,new_core:recovered.pid,supervisor:recovered.supervisor_pid,chrome_pid:chrome.pid,old_workers:0}));
 // A normal CLI call after clean shutdown must start the selected
 // Rust release, not silently spawn Node or restart Chrome.
 const oldRust=await call('ping');
 await wait(async()=>{const r=await call('upgrade-prepare');return r.ready?r:null;},'prepare Rust clean restart');
 await call('upgrade-commit');
 await wait(async()=>{try{await fs.lstat(path.join(runtime,'session-node.lock'));return false;}catch(e){if(e.code!=='ENOENT')throw e;}
  try{process.kill(oldRust.supervisor_pid,0);return false;}catch(e){return e.code==='ESRCH';}},'clean Rust shutdown');
 const restarted=await ensureDaemon();
 assert.equal(restarted.implementation,'rust-production');
 assert.notEqual(restarted.pid,oldRust.pid);
 assert.equal(restarted.managed_chrome.pid,chrome.pid);
 assert.equal((await call('credits-status')).balance,2);
 assert.equal((await call('queue-receipt',{queue_id:b.queue_id})).state,'SENT');
 console.log('PERSISTENT_RUST_RESTART',JSON.stringify({old_pid:oldRust.pid,new_pid:restarted.pid,chrome_pid:chrome.pid}));
 // Kill the actual supervisor while Core and its Worker remain live.
 // Core must detect reparenting, drain its finite admitted action and
 // release the old socket/receipt; LoginGuard starts a new supervisor.
 const unsupervised=spawn(path.join(release,'bin/webhelm-rust-dev'),['--managed',release],{stdio:'ignore'});
 const [unsupervisedCode]=await once(unsupervised,'exit');
 assert.notEqual(unsupervisedCode,0);
 const orphanSession=await call('start',{url:'data:text/html,<title>Orphan Core proof</title>'});
 const orphanCore=await call('ping');
 // A trusted local fixture Action writes a marker only after it has
 // actually entered the worker, then performs a finite browser wait.
 const admittedFile=path.join(scratch,'admitted.txt');
 const finite=call('platform-run',{platform:'proof',action:'finite-drain',session_id:orphanSession.session_id,config:{proof_file:admittedFile}});
 await wait(async()=>await fs.readFile(admittedFile,'utf8')==='started','orphan Core Action admitted');
 assert.equal(workers(orphanCore.pid).length,2);
 process.kill(orphanCore.supervisor_pid,'SIGKILL');
 const admitted=await finite;
 assert.equal(admitted.result.ok,true,JSON.stringify(admitted));
 assert.equal(admitted.result.value.title,'Orphan Core proof');
 await wait(async()=>{
  for(const name of ['session-node.lock','session-node.sock','running-generation.json','crash-recovery.json']){
   try{await fs.lstat(path.join(runtime,name));return false;}catch(e){if(e.code!=='ENOENT')throw e;}
  }
  const ps=execFileSync('ps',['-axo','pid=,pgid=,stat='],{encoding:'utf8'});
  return !ps.split('\n').some(line=>{
   const [pid,group,status]=line.trim().split(/\s+/);
   return Number(group)===orphanCore.pid&&status&&!status.startsWith('Z');
  });
 },'orphan Core graceful drain',30000);
 assert.equal(workers(orphanCore.pid).length,0);
 const reGuard=await guardRun();
 assert.equal(reGuard.implementation,'rust-production');
 assert.equal(reGuard.chrome_guard.status,'healthy');
 const reparented=await call('ping');
 assert.notEqual(reparented.pid,orphanCore.pid);
 assert.notEqual(reparented.supervisor_pid,orphanCore.supervisor_pid);
 assert.equal(reparented.managed_chrome.pid,chrome.pid);
 assert.equal((await call('list')).session_count,0);
 assert.equal((await call('credits-status')).balance,2);
 assert.equal((await call('queue-receipt',{queue_id:b.queue_id})).state,'SENT');
 console.log('MANAGED_SUPERVISOR_LOSS',JSON.stringify({old_supervisor:orphanCore.supervisor_pid,new_supervisor:reparented.supervisor_pid,old_core:orphanCore.pid,new_core:reparented.pid,chrome_pid:chrome.pid,old_workers:0,admitted_action_drained:true}));
 const back=await cli('engine','switch','node','--confirm');
 console.log('SWITCH_TO_NODE',JSON.stringify(back));
 assert.equal(back.changed,true);assert.equal(back.engine,'node');
 assert.equal(selection().engine,'node');
 assert.equal((await call('credits-status')).balance,2);
 const duplicate=await call('queue-enqueue',{platform:'proof',queue:'delivery',config:{...cfg,idempotency_key:'after-switch',message:'Rust',ready_file:readyFile}});
 assert.equal(duplicate.queue_id,b.queue_id);
 assert.equal((await call('ping')).managed_chrome.pid,chrome.pid);
 // An integrity-valid fixture whose executable fails before taking any
 // ownership proves clean automatic rollback, not tamper detection.
 const broken=path.join(scratch,'broken-release');
 await fs.cp(release,broken,{recursive:true});
 await fs.unlink(path.join(broken,'release-integrity.json'));
 await fs.writeFile(path.join(broken,'bin/webhelm-rust-dev'),'#!/bin/sh\nexit 42\n',{mode:0o755});
 const sealed=await sealRelease(broken);
 const failed=await switchEngine(await candidate(broken,sealed.sha256),{request,nodeEntry});
 console.log('ROLLBACK',JSON.stringify(failed));
 assert.equal(failed.rolled_back,true);assert.equal(failed.engine,'node');
 assert.equal((await call('credits-status')).balance,2);
 assert.equal((await call('ping')).managed_chrome.pid,chrome.pid);
 assert.equal((await call('list')).session_count,0);
 assert.equal((await call('queue-list')).items.length,0);
 assert.equal(selection().engine,'node');
 const lines=(await fs.readFile(cfg.output_file,'utf8')).trim().split('\n');assert.equal(lines.length,1);
 // Cleanly stop selected Rust, then stop only the fixture Chrome.
 // The next ordinary CLI call must start a new Chrome with the same
 // persistent profile, independently of the Core process group.
 const selected=await switchEngine(choice,{request,nodeEntry});
 assert.equal(selected.engine,'rust');
 const stored=await call('start',{url:siteUrl});
 try{
  const r=await call('exec',{session_id:stored.session_id,code:'await wait_for_load();\nawait js("localStorage.setItem(\'wh-cold-proof\',\'retained\');localStorage.getItem(\'wh-cold-proof\')")'});
  assert.equal(r.value,'retained');
 }finally{await call('stop',{session_id:stored.session_id});}
 await sleep(3000);
 const prior=await call('ping');
 await wait(async()=>{const p=await call('upgrade-prepare');return p.ready?p:null;},'prepare cold startup');
 await call('upgrade-commit');
 await wait(async()=>{try{await fs.lstat(path.join(runtime,'session-node.lock'));return false;}catch(e){if(e.code!=='ENOENT')throw e;}
  try{process.kill(prior.supervisor_pid,0);return false;}catch(e){return e.code==='ESRCH';}},'cold fixture Rust stopped');
 chrome.kill('SIGTERM');await chromeDone;
 await wait(()=>!execFileSync('ps',['-axo','stat=,command='],{encoding:'utf8'}).split('\n').some(l=>!l.trimStart().startsWith('Z')&&l.includes('--user-data-dir='+profile)),'old Chrome Profile fully stopped',20000);
 process.env.BROWSER_WORKSPACE_CDP_PORT=String(port);
 process.env.WEBHELM_CHROME_PATH=chromePath;
 const coldGuard=await guardRun();
 assert.equal(coldGuard.implementation,'rust-production');
 assert.equal(coldGuard.chrome_guard.status,'healthy');
 const cold=await call('ping');coldPid=cold.managed_chrome.pid;
 assert.equal(cold.implementation,'rust-production');assert.notEqual(coldPid,chrome.pid);
 assert.equal(cold.managed_chrome.profile_dir,profile);
 const read=await call('start',{url:siteUrl});
 try{assert.equal((await call('exec',{session_id:read.session_id,code:'await wait_for_load();\nawait js("localStorage.getItem(\'wh-cold-proof\')")'})).value,'retained');}
 finally{await call('stop',{session_id:read.session_id});}
 assert.equal((await call('credits-status')).balance,2);
 assert.equal((await call('queue-receipt',{queue_id:b.queue_id})).state,'SENT');
 console.log('MANAGED_COLD_START',JSON.stringify({old_chrome:chrome.pid,new_chrome:coldPid,same_profile:true,persistent_local_storage:true}));
 // Idle-browser loss: kill the exact fixture Chrome, not Core. Core
 // must release its own IPC and ownership only after confirming death.
 const beforeLoss=await call('ping');
 assert.equal((await call('list')).session_count,0);
 assert.equal((await call('queue-list')).items.length,0);
 process.kill(coldPid,'SIGKILL');
 await wait(async()=>{
  for(const name of ['session-node.lock','session-node.sock','running-generation.json','crash-recovery.json']){
   try{await fs.lstat(path.join(runtime,name));return false;}catch(e){if(e.code!=='ENOENT')throw e;}
  }
  try{process.kill(beforeLoss.supervisor_pid,0);return false;}catch(e){return e.code==='ESRCH';}
 },'idle Chrome loss clean release',30000);
 const browserGuard=await guardRun();
 assert.equal(browserGuard.implementation,'rust-production');
 assert.equal(browserGuard.chrome_guard.status,'healthy');
 const afterLoss=await call('ping');
 assert.notEqual(afterLoss.managed_chrome.pid,coldPid);
 assert.equal(afterLoss.managed_chrome.profile_dir,profile);
 assert.equal((await call('credits-status')).balance,2);
 assert.equal((await call('queue-receipt',{queue_id:b.queue_id})).state,'SENT');
 const recoveredPage=await call('start',{url:siteUrl});
 try{assert.equal((await call('exec',{session_id:recoveredPage.session_id,code:'await wait_for_load();\nawait js("localStorage.getItem(\'wh-cold-proof\')")'})).value,'retained');}
 finally{await call('stop',{session_id:recoveredPage.session_id});}
 console.log('MANAGED_IDLE_CHROME_LOSS',JSON.stringify({old_chrome:coldPid,new_chrome:afterLoss.managed_chrome.pid,old_core:beforeLoss.pid,new_core:afterLoss.pid,same_profile:true,storage_retained:true}));
 coldPid=afterLoss.managed_chrome.pid;
 console.log(JSON.stringify({pass:true,same_chrome_pid:chrome.pid,queue_aliases_preserved:true,credits_before:3,credits_after:2,rollback:true,crash_recovery:true,supervisor_loss:true,cold_start:true,idle_chrome_loss:true,delivery_count:lines.length,old_wallet_present:Boolean(oldWallet)}));
 success=true;
}finally{
 // The dedicated fixture socket is the only daemon we address.
 try{
  const p=await call('ping');if(p?.ok){await call('stop-all');process.kill(p.pid,'SIGTERM');await wait(async()=>{try{await fs.lstat(path.join(runtime,'session-node.lock'));return false;}catch(e){return e.code==='ENOENT';}},'fixture daemon stopped',20000);}
 }catch(e){success=false;console.error('Fixture cleanup:',e.message);}
 // A cold Chrome is independently detached. Validate the state and
 // exact fixture profile before signaling it, even on test failure.
 try{
  const state=JSON.parse(await fs.readFile(path.join(config,'managed-chrome.json'),'utf8'));
  if(state.pid!==chrome.pid&&state.profile_dir===profile){
   const cmd=execFileSync('ps',['-p',String(state.pid),'-o','command='],{encoding:'utf8'});
   if(!cmd.includes('--user-data-dir='+profile)||!cmd.includes('--remote-debugging-port='+state.port))throw Error('Cold Chrome identity mismatch');
   process.kill(state.pid,'SIGTERM');
   await wait(()=>!execFileSync('ps',['-axo','stat=,command='],{encoding:'utf8'}).split('\n').some(l=>!l.trimStart().startsWith('Z')&&l.includes('--user-data-dir='+profile)),'cold fixture Chrome stopped',20000);
  }
 }catch(e){success=false;console.error('Cold fixture cleanup:',e.message);}
 if(chrome.exitCode===null&&chrome.signalCode===null)chrome.kill('SIGTERM');
 await Promise.race([chromeDone,sleep(10000,undefined,{ref:false})]);
 if(success)await fs.rm(scratch,{recursive:true,force:true});
 else {console.error('Fixture diagnostics preserved at',scratch);process.exitCode=1;}
}
