// Full cross-process Session handoff with a disposable Chrome profile.
// Requires two verified copies of the same v3.0.9 Runtime release.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
const [firstRelease,hash]=process.argv.slice(2);
assert.ok(firstRelease&&hash);
const root=fileURLToPath(new URL('../',import.meta.url));
const home=await fs.realpath(await fs.mkdtemp('/tmp/wh-session-handoff-'));
for(const k of Object.keys(process.env))if(k.startsWith('WEBHELM_')||k==='BU_CDP_URL')delete process.env[k];
process.env.HOME=home;
process.env.WEBHELM_MANAGED_HEADLESS='1';
process.env.WEBHELM_STATS_DISABLED='1';
const dir=path.join(home,'.config/webhelm/runtime');
await fs.mkdir(dir,{recursive:true,mode:0o700});
await fs.cp(path.join(root,'crates/core/tests/fixtures/policy-platforms'),path.join(home,'.local/webhelm/platforms'),{recursive:true});
const html=path.join(home,'proof.html');
await fs.writeFile(html,"<title>Foreground</title><script>window.events=[];for(let n of ['focus','blur','visibilitychange','pagehide','pageshow'])(n==='visibilitychange'?document:window).addEventListener(n,()=>events.push([n,document.visibilityState,document.hasFocus()]));</script>");
const url=pathToFileURL(html).href;
const {request}=await import('../runtime/core/ipc/client.mjs');
const {installSelected,candidate,switchEngine}=await import('../runtime/engine-selection.mjs');
const call=(op,data={})=>request({op,...data},false);
async function wait(fn,label){
 for(let i=0;i<250;i++){try{let x=await fn();if(x)return x}catch{}await sleep(120)}
 throw Error(label+' timed out');
}
async function cdp(p){
 const meta=await (await fetch(p.managed_chrome.endpoint+'/json/version')).json();
 const ws=new WebSocket(meta.webSocketDebuggerUrl);
 await new Promise((res,rej)=>{ws.onopen=res;ws.onerror=rej});
 let i=0;const pending=new Map();
 ws.onmessage=e=>{let a=JSON.parse(e.data),p=pending.get(a.id);if(p){pending.delete(a.id);a.error?p.rej(a.error):p.res(a.result)}};
 const send=(method,params={},sid)=>new Promise((res,rej)=>{let id=++i;pending.set(id,{res,rej});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}))});
 const targets=(await send('Target.getTargets')).targetInfos;
 const worker=targets.find(t=>t.type==='service_worker'&&t.url?.startsWith('chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/'));
 assert.ok(worker);
 const {sessionId:sid}=await send('Target.attachToTarget',{targetId:worker.targetId,flatten:true});
 return {send,sid,ws};
}
async function extension(p,expression){
 const {send,sid,ws}=await cdp(p);
 try{let r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},sid);assert.ok(!r.exceptionDetails,JSON.stringify(r));return r.result.value}
 finally{await send('Target.detachFromTarget',{sessionId:sid});ws.close()}
}
const snapshot=p=>extension(p,"(async()=>({tabs:(await chrome.tabs.query({})).map(t=>({id:t.id,groupId:t.groupId,index:t.index,windowId:t.windowId,url:t.url,active:t.active})),groups:await chrome.tabGroups.query({}),version:chrome.runtime.getManifest().version}))()");
let pass=false,sid;
try{
 const first=await candidate(firstRelease,hash);
 const otherPath=path.join(home,'identical-runtime-release');
 await fs.cp(first.release,otherPath,{recursive:true});
 const second=await candidate(otherPath,hash);
 const thirdPath=path.join(home,'third-runtime-release');
 await fs.cp(first.release,thirdPath,{recursive:true});
 const third=await candidate(thirdPath,hash);
 assert.notEqual(first.release,second.release);
 assert.notEqual(second.release,third.release);
 await installSelected(first,request);
 const initial=await call('ping');
 await extension(initial,`chrome.tabs.create({url:${JSON.stringify(url)},active:true}).then(t=>t.id)`);
 await wait(async()=>{let s=await snapshot(initial);return s.tabs.find(t=>t.url===url&&t.active)},'front page');
 await call('workspace-create',{name:'WeChat',pool_size:1,block_runtime_restart:false});
 const started=await call('start',{workspace:'WeChat',url:'data:text/html,<title>WeChat Resident</title>'});
 sid=started.session_id;
 await wait(async()=>{let s=await snapshot(initial);return s.tabs.some(t=>t.url?.startsWith('data:text/html')&&t.groupId>=0)},'resident page');
 const state=await call('restart-state');
 assert.equal(state.restart_allowed,true,JSON.stringify(state));
 const before=await snapshot(initial);
 const {send,ws}=await cdp(initial);
 const target=(await send('Target.getTargets')).targetInfos.find(t=>t.type==='page'&&t.url===url);
 assert.ok(target);
 const {sessionId:focusSid}=await send('Target.attachToTarget',{targetId:target.targetId,flatten:true});
 await send('Runtime.evaluate',{expression:'window.events=[]',returnByValue:true},focusSid);
 try{
  const result=await switchEngine(second,{request,nodeEntry:null});
  assert.equal(result.changed,true,JSON.stringify(result));
  assert.equal(result.extension_updated,false);
  const next=await call('ping');
  assert.equal(next.session_count,1);
  assert.equal(next.managed_chrome.pid,initial.managed_chrome.pid);
  const list=await call('list');
  assert.deepEqual(list.sessions.map(s=>s.session_id),[sid]);
  assert.equal(list.sessions[0].target_id,started.target_id);
  const exec=await call('exec',{session_id:sid,code:'await page_info()'});
  assert.equal(exec.ok,true,JSON.stringify(exec));
  const after=await snapshot(next);
  assert.deepEqual(after,before,'Chrome Tab/Group/active identity changed');
  const probe=await send('Runtime.evaluate',{expression:'({events:window.events,visible:document.visibilityState,focused:document.hasFocus()})',returnByValue:true},focusSid);
  assert.deepEqual(probe.result.value.events,[],'Foreground focus changed mid-handoff');
  assert.equal(probe.result.value.focused,true);
  assert.equal(probe.result.value.visible,'visible');
  assert.equal(after.version,first.version);
  // The intermediate Runtime itself started from a handoff; a second
  // replacement must not revert to stop-all and destroy the live page.
  const nextResult=await switchEngine(third,{request,nodeEntry:null});
  assert.equal(nextResult.changed,true,JSON.stringify(nextResult));
  const latest=await call('ping');
  assert.equal(latest.session_count,1);
  assert.equal(latest.managed_chrome.pid,initial.managed_chrome.pid);
  const continued=await call('list');
  assert.deepEqual(continued.sessions.map(s=>s.session_id),[sid]);
  assert.equal(continued.sessions[0].target_id,started.target_id);
  const afterSecond=await snapshot(latest);
  assert.deepEqual(afterSecond,before,'Second handoff changed Chrome Tab/Group/active identity');
  const probeSecond=await send('Runtime.evaluate',{expression:'({events:window.events,visible:document.visibilityState,focused:document.hasFocus()})',returnByValue:true},focusSid);
  assert.deepEqual(probeSecond.result.value.events,[],'Foreground changed during repeated handoff');
  assert.equal(probeSecond.result.value.visible,'visible');
  assert.equal(probeSecond.result.value.focused,true);
  const afterExec=await call('exec',{session_id:sid,code:'await page_info()'});
  assert.equal(afterExec.ok,true,JSON.stringify(afterExec));
  console.log('ZERO_FOCUS_RESIDENT_DOUBLE_HANDOFF_PASS',JSON.stringify({runtimes:[initial.pid,next.pid,latest.pid],chrome:latest.managed_chrome.pid,sessionId:sid,tabId:before.tabs.find(t=>t.url?.startsWith('data:text/html'))?.id,foregroundEvents:probeSecond.result.value.events}));
 }finally{await send('Target.detachFromTarget',{sessionId:focusSid}).catch(()=>{});ws.close()}
 pass=true;
}finally{
 if(sid){try{await call('stop',{session_id:sid})}catch(e){console.error('Fixture Session stop:',e.message)}}
 try{
  const ping=await call('ping');
  await wait(async()=>{let p=await call('upgrade-prepare');return p.ready},'cleanup gate');
  await call('upgrade-commit');
  await wait(async()=>{try{process.kill(ping.supervisor_pid,0);return false}catch(e){return e.code==='ESRCH'}},'fixture daemon exit');
  const receipt=JSON.parse(await fs.readFile(path.join(home,'.config/webhelm/managed-chrome.json'),'utf8'));
  process.kill(receipt.pid,'SIGTERM');
 }catch(e){console.error('Fixture daemon cleanup:',e.message);pass=false}
 if(pass)await fs.rm(home,{recursive:true,force:true});else{console.error('E2E failure evidence:',home);process.exitCode=1}
}
