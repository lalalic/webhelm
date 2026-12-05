// Real 2.x Node -> 3.x Rust with a preserved Chrome Profile and
// actual same-key Extension reload, using a disposable HOME only.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import {spawn,execFileSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
const root=fileURLToPath(new URL('../',import.meta.url));
const [legacy,release,digest]=process.argv.slice(2);
assert.ok(legacy&&release&&digest);
const home=await fs.realpath(await fs.mkdtemp('/tmp/wh-cross-version-'));
process.env.HOME=home;
for(const k of Object.keys(process.env))if(k.startsWith('WEBHELM_')||k==='BU_CDP_URL')delete process.env[k];
process.env.WEBHELM_STATS_DISABLED='1';
process.env.WEBHELM_MANAGED_HEADLESS='1';
process.env.WEBHELM_MANAGED_BOOTSTRAP='1';
const config=path.join(home,'.config/webhelm'),runtime=path.join(config,'runtime');
const local=path.join(home,'.local/webhelm'),profile=path.join(local,'chrome');
await fs.mkdir(runtime,{recursive:true,mode:0o700});await fs.mkdir(profile,{recursive:true,mode:0o700});
await fs.cp(path.join(root,'crates/core/tests/fixtures/policy-platforms'),path.join(local,'platforms'),{recursive:true});
const file=path.join(home,'storage.html');await fs.writeFile(file,'<title>Version upgrade storage</title>');
const url=pathToFileURL(file).href;
const chromePath='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const server=net.createServer();await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
const port=server.address().port;await new Promise(r=>server.close(r));
process.env.BROWSER_WORKSPACE_CDP_PORT=String(port);
process.env.WEBHELM_CHROME_PATH=chromePath;
const chrome=spawn(chromePath,[`--user-data-dir=${profile}`,`--remote-debugging-port=${port}`,'--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','about:blank'],{stdio:'ignore'});
const chromeDone=once(chrome,'exit');
const {request}=await import('../runtime/core/ipc/client.mjs');
const {candidate,switchEngine,selection}=await import('../runtime/engine-selection.mjs');
const {sealRelease}=await import('../runtime/release-integrity.mjs');
const nodeEntry=path.join(legacy,'runtime/node-daemon.mjs');
const call=(op,args={})=>request({op,...args},false);
async function wait(fn,label,ms=40000){
 const end=Date.now()+ms;let last;
 while(Date.now()<end){try{const v=await fn();if(v)return v;}catch(e){last=e.message;}await sleep(150);}
 throw Error(label+': '+(last||'timeout'));
}
const healthy=()=>wait(async()=>{const p=await call('ping');return p.chrome_guard?.status==='healthy'?p:null;},'healthy runtime');
async function exec(s,code){const r=await call('exec',{session_id:s.session_id,code});assert.equal(r.ok,true);return r.value;}
let pass=false;
try{
 await wait(async()=>{const r=await fetch('http://127.0.0.1:'+port+'/json/version');return r.ok;},'Chrome ready');
 await fs.writeFile(path.join(config,'managed-chrome.json'),JSON.stringify({pid:chrome.pid,port,profile_dir:profile,chrome_path:chromePath}),{mode:0o600});
 const log=await fs.open(path.join(runtime,'fixture-legacy.log'),'a');
 const node=spawn(path.join(legacy,'bin/node'),[nodeEntry,'daemon'],{detached:true,stdio:['ignore',log.fd,log.fd]});
 node.unref();await log.close();
 const old=await healthy();assert.equal(old.version,'2.0.0');assert.equal(old.managed_chrome.pid,chrome.pid);
 await call('credits-status');
 const db=new DatabaseSync(path.join(config,'credits.sqlite3'));db.prepare('UPDATE wallet SET balance=3').run();db.close();
 const s=await call('start',{url});
 try{assert.equal(await exec(s,`await wait_for_load();\nawait js("localStorage.setItem('cross-version','kept');localStorage.getItem('cross-version')")`),'kept');}
 finally{await call('stop',{session_id:s.session_id});}
 const cfg={idempotency_key:'cross-version',message:'cancelled',group:'same',ready_file:path.join(home,'not-ready'),output_file:path.join(home,'proof.jsonl'),mergeable:false};
 const q=await call('queue-enqueue',{platform:'proof',queue:'delivery',config:cfg});
 await call('queue-cancel',{queue_id:q.queue_id});
 await wait(async()=>!(await call('queue-list')).items.length,'empty queue');
 await sleep(2500);
 // Failure before activation must restore exact 2.0 incumbent.
 const broken=path.join(home,'broken');
 await fs.cp(release,broken,{recursive:true});await fs.unlink(path.join(broken,'release-integrity.json'));
 await fs.writeFile(path.join(broken,'bin/webhelm-rust-dev'),'#!/bin/sh\nexit 42\n',{mode:0o755});
 const sealed=await sealRelease(broken);
 const failure=await switchEngine(await candidate(broken,sealed.sha256),{request,nodeEntry});
 assert.equal(failure.rolled_back,true);assert.equal((await healthy()).version,'2.0.0');
 // Fail after the real Chrome replacement and loaded Extension, at
 // policy readiness. The transaction must restore the old runtime on
 // the original Profile, not merely return an error.
 const late=path.join(home,'late-failure');
 await fs.cp(release,late,{recursive:true});await fs.unlink(path.join(late,'release-integrity.json'));
 await fs.writeFile(path.join(late,'runtime/service-worker/bridge.mjs'),'process.exit(43);\n');
 const lateSeal=await sealRelease(late);
 const lateFailure=await switchEngine(await candidate(late,lateSeal.sha256),{request,nodeEntry});
 assert.equal(lateFailure.rolled_back,true,JSON.stringify(lateFailure));
 const restored=await healthy();assert.equal(restored.version,'2.0.0');
 assert.equal(restored.managed_chrome.profile_dir,profile);
 assert.equal(JSON.parse(await fs.readFile(path.join(local,'extension/manifest.json'),'utf8')).version,'2.0.0');
 assert.equal((await call('credits-status')).balance,3);
 console.log('LATE_VERSION_ROLLBACK_PASS',JSON.stringify({chrome_pid:restored.managed_chrome.pid,version:restored.version}));
 const result=await switchEngine(await candidate(release,digest),{request,nodeEntry});
 assert.equal(result.engine,'rust');assert.equal(result.changed,true,JSON.stringify(result));
 const p=await healthy();assert.equal(p.version,'3.0.0');assert.notEqual(p.managed_chrome.pid,restored.managed_chrome.pid);assert.equal(p.managed_chrome.profile_dir,profile);
 assert.equal(selection().version,'3.0.0');
 assert.equal(JSON.parse(await fs.readFile(path.join(local,'extension/manifest.json'),'utf8')).version,'3.0.0');
 assert.equal((await call('credits-status')).balance,3);
 assert.equal((await call('queue-receipt',{queue_id:q.queue_id})).state,'CANCELLED');
 assert.equal((await call('queue-enqueue',{platform:'proof',queue:'delivery',config:cfg})).queue_id,q.queue_id);
 const a=await call('start',{url});
 try{assert.equal(await exec(a,`await wait_for_load();\nawait js("localStorage.getItem('cross-version')")`),'kept');}
 finally{await call('stop',{session_id:a.session_id});}
 console.log('CROSS_VERSION_PASS',JSON.stringify({from:old.version,to:p.version,old_chrome:chrome.pid,new_chrome:p.managed_chrome.pid,rollback:true,late_rollback:true,extension:'3.0.0',wallet:3,idempotency:true,storage:true}));
 pass=true;
}finally{
 try{const p=await call('ping');if(p.ok){await call('stop-all');process.kill(p.pid,'SIGTERM');await wait(async()=>{try{await fs.lstat(path.join(runtime,'session-node.lock'));return false;}catch(e){return e.code==='ENOENT';}},'daemon stopped',20000);}}catch(e){console.error(e.message);pass=false;}
 try{
  const state=JSON.parse(await fs.readFile(path.join(config,'managed-chrome.json'),'utf8'));
  if(state.pid!==chrome.pid&&state.profile_dir===profile){
   const cmd=execFileSync('ps',['-p',String(state.pid),'-o','command='],{encoding:'utf8'});
   if(!cmd.includes('--user-data-dir='+profile)||!cmd.includes('--remote-debugging-port='+state.port))throw Error('Fixture Chrome identity mismatch');
   process.kill(state.pid,'SIGTERM');
   await wait(()=>!execFileSync('ps',['-axo','stat=,command='],{encoding:'utf8'}).split('\n').some(l=>!l.trimStart().startsWith('Z')&&l.includes('--user-data-dir='+profile)),'fixture Chrome stopped',20000);
  }
 }catch(e){pass=false;console.error('Chrome cleanup:',e.message);}
 if(chrome.exitCode===null&&chrome.signalCode===null)chrome.kill('SIGTERM');
 await chromeDone;
 if(pass)await fs.rm(home,{recursive:true,force:true});else console.error('Fixture evidence',home);
}
