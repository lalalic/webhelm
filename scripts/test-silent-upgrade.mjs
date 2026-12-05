// Real cross-version upgrade and rollback against an isolated managed Chrome.
// Only fixture tabs, disposable profile and local files are used.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
const root=fileURLToPath(new URL('../',import.meta.url));
const [oldPath,oldSha,newPath,newSha]=process.argv.slice(2);
assert.ok(oldPath&&oldSha&&newPath&&newSha,'Usage: test-silent-upgrade OLD SHA NEW SHA');
const home=await fs.realpath(await fs.mkdtemp('/tmp/wh-silent-'));
process.env.HOME=home;
for(const k of Object.keys(process.env))if(k.startsWith('WEBHELM_')||k==='BU_CDP_URL')delete process.env[k];
process.env.WEBHELM_STATS_DISABLED='1';
process.env.WEBHELM_MANAGED_HEADLESS='1';
const config=path.join(home,'.config/webhelm'),runtime=path.join(config,'runtime');
const local=path.join(home,'.local/webhelm'),profile=path.join(local,'chrome');
await fs.mkdir(runtime,{recursive:true,mode:0o700});
await fs.cp(path.join(root,'crates/core/tests/fixtures/policy-platforms'),path.join(local,'platforms'),{recursive:true});
const file=path.join(home,'proof.html');await fs.writeFile(file,'<title>Foreground proof</title>');
const url=pathToFileURL(file).href;
const {request}=await import('../runtime/core/ipc/client.mjs');
const {candidate,installSelected,switchEngine,selection}=await import('../runtime/engine-selection.mjs');
const {sealRelease}=await import('../runtime/release-integrity.mjs');
const call=(op,args={})=>request({op,...args},false);
async function wait(fn,label,ms=40000){
 let last;const deadline=Date.now()+ms;
 while(Date.now()<deadline){try{const v=await fn();if(v)return v;}catch(e){last=e.message;}await sleep(100);}
 throw Error(label+': '+(last||'timeout'));
}
async function stop(){
 const p=await call('ping');await call('stop-all');
 await wait(async()=>{const v=await call('upgrade-prepare');return v.ready},'prepare');
 await call('upgrade-commit');
 await wait(async()=>{try{await fs.stat(path.join(runtime,'session-node.lock'));return false}catch(e){if(e.code!=='ENOENT')throw e}
  try{process.kill(p.supervisor_pid,0);return false}catch(e){return e.code==='ESRCH'}},'stop');
}
async function extensionEval(p,expression){
 const endpoint=p.managed_chrome.endpoint;
 const metadata=await (await fetch(endpoint+'/json/version')).json();
 const ws=new WebSocket(metadata.webSocketDebuggerUrl);
 await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject});
 let seq=0;const pending=new Map();
 ws.onmessage=e=>{const m=JSON.parse(e.data);const r=pending.get(m.id);if(r){pending.delete(m.id);m.error?r.reject(Error(m.error.message)):r.resolve(m.result)}};
 const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{
  const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));
 });
 try{
  const t=(await send('Target.getTargets')).targetInfos.find(t=>t.type==='service_worker'&&t.url.startsWith('chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/'));
  assert.ok(t,'Extension worker missing');
  const {sessionId}=await send('Target.attachToTarget',{targetId:t.targetId,flatten:true});
  const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},sessionId);
  assert.ok(!r.exceptionDetails,JSON.stringify(r.exceptionDetails));
  await send('Target.detachFromTarget',{sessionId});
  return r.result.value;
 }finally{ws.close()}
}
const snapshot=p=>extensionEval(p,`(async()=>({version:chrome.runtime.getManifest().version,active:(await chrome.tabs.query({active:true})).map(t=>({id:t.id,url:t.url,windowId:t.windowId})),groups:(await chrome.tabGroups.query({})).filter(g=>g.title==='Fixture user group').map(g=>({id:g.id,collapsed:g.collapsed})),tabs:(await chrome.tabs.query({})).filter(t=>t.url===${JSON.stringify(url)}).map(t=>({id:t.id,groupId:t.groupId,url:t.url}))}))()`);
let pass=false;
try{
 const old=await candidate(oldPath,oldSha),next=await candidate(newPath,newSha);
 assert.notEqual(old.version,next.version);
 await installSelected(old,request);
 const first=await call('ping');
 await extensionEval(first,`(async()=>{const w=await chrome.windows.getLastFocused({windowTypes:['normal']});const t=await chrome.tabs.create({windowId:w.id,url:${JSON.stringify(url)},active:true});const g=await chrome.tabs.group({tabIds:[t.id]});await chrome.tabGroups.update(g,{title:'Fixture user group',collapsed:false});return t.id})()`);
 const before=await wait(async()=>{const s=await snapshot(first);return s.tabs.length&&s.active.some(t=>t.url===url)?s:null},'foreground fixture');
 const blocked=await call('start',{url:'about:blank'});
 await assert.rejects(switchEngine(next,{request,nodeEntry:null}),/Active Sessions/);
 await call('stop',{session_id:blocked.session_id});
 const switched=await switchEngine(next,{request,nodeEntry:null});
 assert.equal(switched.changed,true,JSON.stringify(switched));
 const after=await call('ping');assert.notEqual(after.pid,first.pid);assert.equal(after.version,next.version);
 assert.equal(after.managed_chrome.pid,first.managed_chrome.pid);
 const observed=await snapshot(after);
 assert.equal(observed.version,next.version);
 assert.deepEqual(observed.active,before.active);assert.deepEqual(observed.groups,before.groups);assert.deepEqual(observed.tabs,before.tabs);
 console.log('SILENT_CROSS_VERSION_PASS',JSON.stringify({old:old.version,new:next.version,chrome:after.managed_chrome.pid,oldCore:first.pid,newCore:after.pid,active:observed.active,groups:observed.groups}));
 // A verified but unstartable newer candidate must roll back the Extension
 // and Core on that same Chrome, without changing the selected user tab.
 const broken=path.join(home,'broken');await fs.cp(next.release,broken,{recursive:true});
 await fs.unlink(path.join(broken,'release-integrity.json'));
 const version=next.version.split('.').map(Number);version[2]++;const fakeVersion=version.join('.');
 for(const name of ['package.json','runtime/extension/manifest.json']){
  const p=path.join(broken,name),v=JSON.parse(await fs.readFile(p,'utf8'));v.version=fakeVersion;await fs.writeFile(p,JSON.stringify(v));
 }
 await fs.writeFile(path.join(broken,'bin/webhelm-rust-dev'),'#!/bin/sh\nexit 17\n',{mode:0o755});
 const sealed=await sealRelease(broken),bad=await candidate(broken,sealed.sha256);
 const rolled=await switchEngine(bad,{request,nodeEntry:null});assert.equal(rolled.rolled_back,true,JSON.stringify(rolled));
 const restored=await call('ping');assert.equal(restored.version,next.version);assert.equal(restored.managed_chrome.pid,first.managed_chrome.pid);
 assert.deepEqual(await snapshot(restored),observed);assert.equal(selection().release,next.release);
 console.log('SILENT_ROLLBACK_PASS',JSON.stringify({chrome:restored.managed_chrome.pid,core:restored.pid,extension:next.version}));
 pass=true;
}finally{
 try{await stop()}catch(e){pass=false;console.error('Fixture stop:',e.message)}
 try{
  const s=JSON.parse(await fs.readFile(path.join(config,'managed-chrome.json'),'utf8'));
  assert.equal(s.profile_dir,profile);
  const cmd=execFileSync('ps',['-p',String(s.pid),'-o','command='],{encoding:'utf8'});
  assert.ok(cmd.includes('--user-data-dir='+profile));process.kill(s.pid,'SIGTERM');
  await wait(()=>{try{process.kill(s.pid,0);return false}catch(e){return e.code==='ESRCH'}},'fixture Chrome stop');
 }catch(e){pass=false;console.error('Fixture Chrome stop:',e.message)}
 if(pass)await fs.rm(home,{recursive:true,force:true});else{console.error('Fixture evidence:',home);process.exitCode=1}
}
