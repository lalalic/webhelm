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
const file=path.join(home,'proof.html');await fs.writeFile(file,`<title>Foreground proof</title><script>window.focusEvents=[];for(const e of ['focus','blur','visibilitychange','pagehide','pageshow'])(e==='visibilitychange'?document:window).addEventListener(e,()=>window.focusEvents.push({event:e,visibility:document.visibilityState,focused:document.hasFocus(),time:Date.now()}));</script>`);
const url=pathToFileURL(file).href;
const {request}=await import('../runtime/core/ipc/client.mjs');
const {candidate,installSelected,switchEngine,selection,extensionSelection,updateExtension}=await import('../runtime/engine-selection.mjs');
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
// Tests use a fresh Chrome profile. Unpacked extensions require Chrome's
// Developer mode to remain enabled across successive MV3 reloads.
// Configure this in the fixture ONLY, before foreground focus monitoring.
async function enableFixtureDeveloperMode(endpoint){
 const meta=await (await fetch(endpoint+'/json/version')).json();
 const ws=new WebSocket(meta.webSocketDebuggerUrl);
 await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject});
 let id=0;const pending=new Map();
 ws.onmessage=event=>{const x=JSON.parse(event.data),p=pending.get(x.id);
  if(p){pending.delete(x.id);x.error?p.reject(Error(x.error.message)):p.resolve(x.result)}
 };
 const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{
  const serial=++id;pending.set(serial,{resolve,reject});
  ws.send(JSON.stringify({id:serial,method,params,...(sessionId?{sessionId}:{})}));
 });
 let tab,sessionId;
 try{
  tab=(await send('Target.createTarget',{url:'chrome://extensions/',background:true})).targetId;
  sessionId=(await send('Target.attachToTarget',{targetId:tab,flatten:true})).sessionId;
  await send('Runtime.enable',{},sessionId);
  const script=`(async()=>{
   let manager,toolbar,toggle;
   for(let i=0;i<50;i++){
    manager=document.querySelector('extensions-manager');
    toolbar=manager?.shadowRoot?.querySelector('extensions-toolbar');
    toggle=toolbar?.shadowRoot?.querySelector('#devMode');
    if(toggle)break;
    await new Promise(resolve=>setTimeout(resolve,50));
   }
   if(!toggle)throw Error('Chrome Developer mode control missing');
   if(!toggle.checked)toggle.click();
   for(let i=0;i<50;i++){
    if(manager.inDevMode&&toggle.checked)return {enabled:true};
    await new Promise(resolve=>setTimeout(resolve,50));
   }
   throw Error('Chrome Developer mode did not persist');
  })()`;
  const r=await send('Runtime.evaluate',{expression:script,returnByValue:true,awaitPromise:true},sessionId);
  assert.ok(!r.exceptionDetails,'Cannot enable Developer mode: '+JSON.stringify(r.exceptionDetails));
  assert.equal(r.result.value?.enabled,true,'Fixture Developer mode must be on');
  console.log('FIXTURE_DEVELOPER_MODE_ON');
 }finally{
  if(sessionId)await send('Target.detachFromTarget',{sessionId}).catch(()=>{});
  if(tab)await send('Target.closeTarget',{targetId:tab}).catch(()=>{});
  ws.close();
 }
}
const snapshot=p=>extensionEval(p,`(async()=>({version:chrome.runtime.getManifest().version,active:(await chrome.tabs.query({active:true})).map(t=>({id:t.id,url:t.url,windowId:t.windowId})),groups:(await chrome.tabGroups.query({})).map(g=>({id:g.id,title:g.title,collapsed:g.collapsed,windowId:g.windowId})),tabs:(await chrome.tabs.query({})).filter(t=>t.url===${JSON.stringify(url)}||t.url?.startsWith('chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/')||t.url?.startsWith('http://127.0.0.1:19481/')).map(t=>({id:t.id,groupId:t.groupId,url:t.url,active:t.active,windowId:t.windowId,index:t.index}))}))()`);
let pass=false;
try{
 const old=await candidate(oldPath,oldSha),next=await candidate(newPath,newSha);
 assert.notEqual(old.version,next.version);
 await installSelected(old,request);
 const first=await call('ping');
 await enableFixtureDeveloperMode(first.managed_chrome.endpoint);
 await extensionEval(first,`(async()=>{const w=await chrome.windows.getLastFocused({windowTypes:['normal']});const t=await chrome.tabs.create({windowId:w.id,url:${JSON.stringify(url)},active:true});const g=await chrome.tabs.group({tabIds:[t.id]});await chrome.tabGroups.update(g,{title:'Fixture user group',collapsed:false});return t.id})()`);
 const before=await wait(async()=>{const s=await snapshot(first);return s.tabs.length&&s.active.some(t=>t.url===url)?s:null},'foreground fixture');
 const watchFocus=async()=>{
  const endpoint=first.managed_chrome.endpoint;
  const metadata=await (await fetch(endpoint+'/json/version')).json();
  const ws=new WebSocket(metadata.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject});
  let id=0;const pending=new Map();
  ws.onmessage=e=>{const v=JSON.parse(e.data),p=pending.get(v.id);if(p){pending.delete(v.id);v.error?p.reject(Error(v.error.message)):p.resolve(v.result)}};
  const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{const current=++id;pending.set(current,{resolve,reject});ws.send(JSON.stringify({id:current,method,params,...(sessionId?{sessionId}:{})}));});
  const target=(await send('Target.getTargets')).targetInfos.find(t=>t.type==='page'&&t.url===url);
  const {sessionId}=await send('Target.attachToTarget',{targetId:target.targetId,flatten:true});
  await send('Runtime.evaluate',{expression:'window.focusEvents=[];true',returnByValue:true},sessionId);
  return async()=>{const r=await send('Runtime.evaluate',{expression:'({events:window.focusEvents,visible:document.visibilityState,focused:document.hasFocus()})',returnByValue:true},sessionId);await send('Target.detachFromTarget',{sessionId});ws.close();return r.result.value};
 };
 const focusProbe=await watchFocus();
 const advance=await extensionEval(first,"chrome.tabs.create({url:chrome.runtime.getURL('actions.html'),active:false}).then(t=>t.id)");
 const withAdvance=await wait(async()=>{const v=await snapshot(first);return v.tabs.some(t=>t.url?.endsWith('/actions.html'))?v:null},'Advance tab');
 // Normal Runtime switch must NEVER reload Extension, including when a
 // visible-capable but inactive Extension UI page exists.
 assert.equal(withAdvance.version,old.version);
 // Reuse the existing restart-tolerant Workspace policy. It must not be
 // replaced with a blanket session_count>0 veto.
 const configured=await call('workspace-create',{name:'WeChat',pool_size:1,block_runtime_restart:false});
 assert.equal(configured.blockRuntimeRestart,false);
 const resident=await call('start',{url:'about:blank',workspace:'WeChat'});
 const allowed=await call('restart-state');
 assert.equal(allowed.session_count,1);
 assert.equal(allowed.restart_allowed,true,'WeChat exemption must not block Runtime updates');
 assert.equal(allowed.blocking_session_count,0);
 await call('stop',{session_id:resident.session_id});
 const blocked=await call('start',{url:'about:blank'});
 const duringBlock=await snapshot(first);
 await assert.rejects(switchEngine(next,{request,nodeEntry:null}),/Active Sessions/);
 assert.deepEqual(await snapshot(first),duringBlock,'Blocked Session must not be touched');
 await call('stop',{session_id:blocked.session_id});
 const afterResident=await snapshot(first);
 const switched=await switchEngine(next,{request,nodeEntry:null});
 assert.equal(switched.extension_updated,false);
 assert.equal(switched.changed,true,JSON.stringify(switched));
 const after=await call('ping');assert.notEqual(after.pid,first.pid);assert.equal(after.version,next.version);
 assert.equal(after.managed_chrome.pid,first.managed_chrome.pid);
 const observed=await snapshot(after);
 assert.equal(observed.version,old.version,'Runtime-only upgrade must leave installed Extension on old version');
 assert.equal(extensionSelection().release,old.release,'Runtime must pin installed Extension independently');
 assert.equal(JSON.parse(await fs.readFile(path.join(local,'extension/manifest.json'),'utf8')).version,old.version);
 assert.deepEqual(observed.active,afterResident.active);assert.deepEqual(observed.groups,afterResident.groups);assert.deepEqual(observed.tabs,afterResident.tabs);
 const focus=await focusProbe();
 assert.deepEqual(focus.events,[],'Foreground tab changed focus or visibility DURING upgrade');
 assert.equal(focus.visible,'visible');assert.equal(focus.focused,true);
 console.log('RUNTIME_ONLY_NO_EXTENSION_RELOAD_PASS',JSON.stringify({old:old.version,new:next.version,extension:observed.version,chrome:after.managed_chrome.pid,oldCore:first.pid,newCore:after.pid,active:observed.active,groups:observed.groups}));
 // A broken Runtime candidate must roll back the Runtime only; Extension stays intact.
 const broken=path.join(home,'broken');await fs.cp(next.release,broken,{recursive:true});
 await fs.unlink(path.join(broken,'release-integrity.json'));
 const version=next.version.split('.').map(Number);version[2]++;const fakeVersion=version.join('.');
 for(const name of ['package.json','runtime/extension/manifest.json']){
  const p=path.join(broken,name),v=JSON.parse(await fs.readFile(p,'utf8'));v.version=fakeVersion;await fs.writeFile(p,JSON.stringify(v));
 }
 await fs.writeFile(path.join(broken,'bin/webhelm-rust-dev'),'#!/bin/sh\nexit 17\n',{mode:0o755});
 const sealed=await sealRelease(broken),bad=await candidate(broken,sealed.sha256);
 const rollbackFocusProbe=await watchFocus();
 const rolled=await switchEngine(bad,{request,nodeEntry:null});assert.equal(rolled.rolled_back,true,JSON.stringify(rolled));
 const restored=await call('ping');assert.equal(restored.version,next.version);assert.equal(restored.managed_chrome.pid,first.managed_chrome.pid);
 assert.deepEqual(await snapshot(restored),observed);assert.equal(selection().release,next.release);
 const rollbackFocus=await rollbackFocusProbe();
 assert.deepEqual(rollbackFocus.events,[],'Foreground Tab changed focus during rollback');
 assert.equal(rollbackFocus.focused,true);assert.equal(rollbackFocus.visible,'visible');
 console.log('RUNTIME_ONLY_ROLLBACK_PASS',JSON.stringify({chrome:restored.managed_chrome.pid,core:restored.pid,extension:observed.version}));
 // The direct Extension operation must preserve active foreground, native
 // Group and Tab IDs, with a ONE-TIME URL migration to the HTTP Idle origin.
 process.env.WEBHELM_EXTENSION_UPDATE_APPROVED='1';
 await extensionEval(restored,`chrome.tabs.remove(${advance}).then(()=>true)`);
 const beforeExtension=await snapshot(restored);
 const extensionFocusProbe=await watchFocus();
 const extensionChange=await updateExtension(next,{request,nodeEntry:null});
 assert.equal(extensionChange.extension_updated,true,JSON.stringify(extensionChange));
 assert.equal(extensionChange.changed,false);
 assert.equal(selection().release,next.release);
 assert.equal(extensionSelection().release,next.release);
 const updated=await call('ping');
 assert.equal(updated.pid,restored.pid,'Extension reload must not stop Runtime');
 assert.equal(updated.managed_chrome.pid,first.managed_chrome.pid);
 const extObserved=await snapshot(updated);
 assert.equal(extObserved.version,next.version);
 assert.deepEqual(extObserved.active,beforeExtension.active);
 assert.deepEqual(extObserved.groups,beforeExtension.groups,'Extension reload must retain Group identity');
 const beforeTabs=beforeExtension.tabs.map(t=>({...t,url:t.url?.replace(
  /^chrome-extension:\/\/kkkpgmhpoeceojalkpfdidffdfnlgdog\/helm.html\?(?=.*role=idle)/,
  'http://127.0.0.1:19481/helm.html?'
 )}));
 assert.deepEqual(extObserved.tabs,beforeTabs,'Only first-time Idle URL migration is allowed');
 // Prove the migrated page actually executes scripts and can communicate
 // through its allowlisted external Extension channel (not just retain an ID).
 const idleTab=extObserved.tabs.find(t=>t.url?.startsWith('http://127.0.0.1:19481/helm.html?'));
 assert.ok(idleTab,'Persistent HTTP Idle tab missing');
 const htmlResponse=await fetch('http://127.0.0.1:19481/helm.html');
 assert.equal(htmlResponse.status,200);
 assert.match(await htmlResponse.text(),/id="sponsor-area"/);
 assert.equal((await fetch('http://127.0.0.1:19481/service-worker.mjs')).status,404);
 const meta=await(await fetch(updated.managed_chrome.endpoint+'/json/version')).json();
 const ws=new WebSocket(meta.webSocketDebuggerUrl);
 await new Promise((res,rej)=>{ws.onopen=res;ws.onerror=rej});
 let seq=0;const pending=new Map();
 ws.onmessage=event=>{const x=JSON.parse(event.data),p=pending.get(x.id);
  if(p){pending.delete(x.id);x.error?p.reject(Error(x.error.message)):p.resolve(x.result)}
 };
 const cdpSend=(method,params={},sessionId)=>new Promise((resolve,reject)=>{
  const id=++seq;pending.set(id,{resolve,reject});
  ws.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));
 });
 let idleSid;
 try{
  const target=(await cdpSend('Target.getTargets')).targetInfos.find(t=>t.type==='page'&&t.url===idleTab.url);
  assert.ok(target,'HTTP Idle CDP page missing');
  idleSid=(await cdpSend('Target.attachToTarget',{targetId:target.targetId,flatten:true})).sessionId;
  const expression=`Promise.race([
   (async()=>{
    const bridge=await import('/idle-bridge.mjs');
    const response=await bridge.idleMessage('ads.identity');
    return {title:document.title,status:document.getElementById('status-label')?.textContent,reply:response};
   })(),new Promise((_,reject)=>setTimeout(()=>reject(Error('Idle bridge timed out')),4000))
  ])`;
  const reply=await cdpSend('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},idleSid);
  assert.ok(!reply.exceptionDetails,JSON.stringify(reply.exceptionDetails));
  assert.equal(reply.result.value.title,'WebHelm · Idle');
  assert.equal(reply.result.value.reply?.ok,true,'HTTP Idle advertisement bridge failed');
  console.log('PERSISTENT_IDLE_HTTP_BRIDGE_PASS',JSON.stringify({tabId:idleTab.id,groupId:idleTab.groupId,bridge:reply.result.value.reply.ok}));
 }finally{
  if(idleSid)await cdpSend('Target.detachFromTarget',{sessionId:idleSid}).catch(()=>{});
  ws.close();
 }
 const extensionFocus=await extensionFocusProbe();
 assert.deepEqual(extensionFocus.events,[]);
 assert.equal(extensionFocus.focused,true);
 const {reloadAndVerify}=await import('../runtime/extension-direct-update.mjs');
 for(let i=0;i<2;i++){
  const repeatedFocusProbe=await watchFocus();
  await reloadAndVerify(updated.managed_chrome.endpoint,next.version);
  const afterReload=await snapshot(updated);
  assert.deepEqual(afterReload.tabs,extObserved.tabs,'Repeat reload changed Tab IDs or URLs');
  assert.deepEqual(afterReload.groups,extObserved.groups,'Repeat reload rebuilt Workspace group');
  assert.deepEqual(afterReload.active,extObserved.active,'Repeat reload activated another tab');
  const repeatFocus=await repeatedFocusProbe();
  assert.deepEqual(repeatFocus.events,[]);
  assert.equal(repeatFocus.focused,true);
 }
 console.log('PERSISTENT_IDLE_DOUBLE_EXTENSION_RELOAD_PASS',JSON.stringify({chrome:updated.managed_chrome.pid,core:updated.pid,extension:extObserved.version,groupIds:extObserved.groups.map(g=>g.id),tabIds:extObserved.tabs.map(t=>t.id)}));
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
