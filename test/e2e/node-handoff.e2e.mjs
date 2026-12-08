import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {stageExtension,EXTENSION_ID} from '../../runtime/extension-manager.mjs';
import {upgradeRuntime} from '../../runtime/auto-update.mjs';
import {stageRuntimeForLoginGuard,activateRuntime,currentRuntimePath} from '../../runtime/login-guard.mjs';
import {chromeMajor,chromeLaunchArgs} from '../../runtime/chrome.mjs';
import {transferEngineHandoff} from '../../runtime/core/session/engine-handoff.mjs';
import {readHandoff} from '../../runtime/core/session/handoff.mjs';
import {verifyBundleFiles} from '../../runtime/official-bundle.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-handoff-live-'));
const repo=fileURLToPath(new URL('../../',import.meta.url));
const home=path.join(root,'home');
function release(version){
 const source=path.join(root,'source-'+version);
 fs.mkdirSync(source,{recursive:true});
 for(const dir of ['runtime','bin'])fs.cpSync(path.join(repo,dir),path.join(source,dir),{recursive:true});
 for(const file of ['package.json','runtime/extension/manifest.json']){
  const f=path.join(source,file),json=JSON.parse(fs.readFileSync(fileURLToPath(new URL(file, new URL('../../',import.meta.url))),'utf8'));
  json.version=version;fs.writeFileSync(f,JSON.stringify(json));
 }
 return source;
}
const version=JSON.parse(fs.readFileSync(path.join(repo,'package.json'))).version;
const releases=[0,1,2].map(n=>release(version.replace(/\d+$/,x=>String(Number(x)+n))));
const initial=stageRuntimeForLoginGuard({home,source:releases[0]});
activateRuntime(initial.path,{home});
const daemonFile=()=>fs.realpathSync(path.join(currentRuntimePath(home),'runtime/node-daemon.mjs'));
const ext=stageExtension(path.join(root,'extension'));
const profile=path.join(root,'chrome');
const cfg=path.join(root,'config'),runtime=path.join(root,'runtime'),socket=path.join(runtime,'session-node.sock');
const platformDir=path.join(root,'platforms');
fs.mkdirSync(path.join(platformDir,'proof','actions'),{recursive:true});
fs.writeFileSync(path.join(platformDir,'proof','manifest.yaml'),`platform: proof
actions:
  recover:
    path: actions/recover.mjs
    description: "Set the fixture input #v to recovered and return its value."
    credits: 0
    output:
      type: object
      properties:
        value:
          type: string
      required: [value]
      additionalProperties: false
`);
fs.writeFileSync(path.join(platformDir,'proof','actions','recover.mjs'),`
export async function run({helpers}) {
 await helpers.ai.healagent({error:'Expected fixture failure',context:{target:'#v'}});
}
export async function verify({helpers,result}) {
 return result.value==='recovered' && await helpers.js("document.querySelector('#v').value")===result.value;
}
`);
const provider=path.join(root,'provider.mjs');
const recoveryCode='await js("document.querySelector(\'#v\').value=\'recovered\'")';
fs.writeFileSync(provider,`
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
const p=JSON.parse(fs.readFileSync(0,'utf8'));
const r=spawnSync(process.execPath,[p.cli,'session','exec',p.session_id],{
 input:${JSON.stringify(recoveryCode)},encoding:'utf8'});
if(r.status!==0)throw Error(r.stderr+r.stdout);
console.log(JSON.stringify({value:JSON.parse(r.stdout).value}));
`);

const port=await new Promise((resolve,reject)=>{
 const s=net.createServer();s.once('error',reject);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});
});
const endpoint='http://127.0.0.1:'+port;
const exe=process.env.WEBHELM_TEST_CHROME||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const major=chromeMajor(exe);
const browserLog=fs.openSync(path.join(root,'browser.log'),'a'),daemonLog=fs.openSync(path.join(root,'daemon.log'),'a');
const chrome=spawn(exe,[...chromeLaunchArgs(profile,port,ext.path,major).slice(0,-1),'--headless=new','--disable-gpu','about:blank'],{stdio:['ignore',browserLog,browserLog]});
const env={...process.env,HOME:home,WEBHELM_CONFIG_ROOT:cfg,WEBHELM_LOCAL_ROOT:path.join(root,'local'),WEBHELM_RUNTIME_DIR:runtime,
 WEBHELM_SOCKET:socket,WEBHELM_LOCK:path.join(runtime,'session-node.lock'),WEBHELM_CDP_URL:endpoint,WEBHELM_EXTENSION_HOME:ext.path,
 WEBHELM_PLATFORM_DIR:platformDir,WEBHELM_PACKS_HOME:path.join(root,'packs'),WEBHELM_QUEUE_PAUSED:'1',
 WEBHELM_STATS_DISABLED:'1',WEBHELM_SITE_HEARTBEAT_POLL_MS:'600000',WEBHELM_SOURCE_MODE:'0'};
if(process.env.WEBHELM_TEST_OFFICIAL_BUNDLE_DIR){
 const source=process.env.WEBHELM_TEST_OFFICIAL_BUNDLE_DIR,metadata=verifyBundleFiles(source);
 const base=path.join(env.WEBHELM_PACKS_HOME,'webhelm-actions'),dest=path.join(base,'versions',metadata.version);
 fs.mkdirSync(dest,{recursive:true});
 for(const name of ['official-actions.mjs','manifest.json','manifest.sig'])fs.copyFileSync(path.join(source,name),path.join(dest,name));
 fs.symlinkSync(dest,path.join(base,'current'));
}
if(process.env.WEBHELM_TEST_HEALAGENT_CODEX==='1')env.CODEX_HOME=process.env.CODEX_HOME||path.join(os.homedir(),'.codex');
let daemon,ws,server,serial=0;
const pending=new Map();
async function wait(fn,label,n=100){
 for(let i=0;i<n;i++){try{const v=await fn();if(v)return v;}catch{}await sleep(100);}
 throw Error('Timed out: '+label);
}
async function cdp(method,params={},sessionId){
 const id=++serial;
 return new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout '+method));},10000);
  pending.set(id,{resolve:v=>{clearTimeout(timer);resolve(v)},reject:e=>{clearTimeout(timer);reject(e)}});
  ws.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));
 });
}
async function evaluate(sid,expression){
 const r=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},sid);
 if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));
 return r.result.value;
}
async function request(op,extra={}){
 return new Promise((resolve,reject)=>{
  const c=net.createConnection(socket);let data='';
  const timer=setTimeout(()=>{c.destroy();reject(Error('IPC timeout '+op));},process.env.WEBHELM_TEST_HEALAGENT_CODEX==='1'&&op==='platform-run'?190000:15000);
  c.setEncoding('utf8');c.on('connect',()=>c.write(JSON.stringify({op,...extra})+'\n'));
  c.on('data',chunk=>{data+=chunk;if(data.includes('\n')){clearTimeout(timer);c.destroy();const v=JSON.parse(data.split('\n')[0]);v.error?reject(Error(v.error)):resolve(v);}});
  c.on('error',e=>{clearTimeout(timer);reject(e)});
 });
}
async function startDaemon(){
 daemon=spawn(process.execPath,[daemonFile(),'daemon'],{env,stdio:['ignore',daemonLog,daemonLog]});
 return wait(()=>request('ping'),'Node daemon ping');
}
async function stop(child){
 if(!child||child.exitCode!==null||child.signalCode!==null)return;
 const exited=once(child,'exit');child.kill('SIGTERM');
 await Promise.race([exited,sleep(10000,undefined,{ref:false}).then(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL')})]);
}
try{
 const info=await wait(async()=>{const r=await fetch(endpoint+'/json/version');return r.json();},'disposable Chrome');
 ws=new WebSocket(info.webSocketDebuggerUrl);
 await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true})});
 ws.addEventListener('message',event=>{const m=JSON.parse(event.data),p=pending.get(m.id);if(!p)return;pending.delete(m.id);m.error?p.reject(Error(m.error.message)):p.resolve(m.result)});
 if(major>138)assert.equal((await cdp('Extensions.loadUnpacked',{path:ext.path})).id,EXTENSION_ID);
 const worker=await wait(async()=>(await cdp('Target.getTargets')).targetInfos.find(t=>t.type==='service_worker'&&t.url.includes(EXTENSION_ID)),'extension worker');
 let sid=(await cdp('Target.attachToTarget',{targetId:worker.targetId,flatten:true})).sessionId;
 assert.equal(await evaluate(sid,"chrome.tabs.query({}).then(t=>t.filter(x=>x.url.endsWith('/welcome.html')).length)"),0);
 assert.ok(['active','idle','locked'].includes(await evaluate(sid,'chrome.idle.queryState(15)')),
   'real MV3 Extension exposes native Chrome idle-state API');
 console.log('PASS: real Extension native idle-state API works without broad page listeners');
 console.log('PASS: fresh extension installation does not open a welcome tab');
 const settings=(await cdp('Target.createTarget',{url:'chrome://extensions/',background:true})).targetId;
 const settingsSid=(await cdp('Target.attachToTarget',{targetId:settings,flatten:true})).sessionId;
 try{
  assert.equal(await evaluate(settingsSid,`(async()=>{
   for(let i=0;i<80;i++){
    const manager=document.querySelector('extensions-manager');
    const toggle=manager?.shadowRoot?.querySelector('extensions-toolbar')?.shadowRoot?.querySelector('#devMode');
    if(toggle){if(!toggle.checked)toggle.click();for(let j=0;j<80;j++){if(manager.inDevMode&&toggle.checked)return true;await new Promise(r=>setTimeout(r,50));}}
    await new Promise(r=>setTimeout(r,50));
   }return false;
  })()`),true);
 }finally{await cdp('Target.closeTarget',{targetId:settings});}

 server=http.createServer((_req,res)=>{res.setHeader('content-type','text/html');res.end('<!doctype html><title>Node handoff fixture</title><input id="v" value="preserved"><div>Media Captions Export</div>')});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const url='http://127.0.0.1:'+server.address().port;
 let ping=await startDaemon();
 await wait(()=>request('workspace-create',{name:'Resident',pool_size:1,block_runtime_restart:false}),'resident workspace');
 const s=await request('start',{workspace:'Resident',url});
 await wait(async()=>{const r=await request('exec',{session_id:s.session_id,code:'await title()'});return r.value==='Node handoff fixture'},'fixture title');
 if(process.env.WEBHELM_TEST_OFFICIAL_BUNDLE_DIR){
  await request('exec',{session_id:s.session_id,code:'await goto_url('+JSON.stringify(url+'/capcut.com')+')'});
  const compiled=await request('platform-run',{platform:'capcut',action:'inspect-editor',session_id:s.session_id});
  assert.equal(compiled.result.ok,true,JSON.stringify(compiled));
  assert.deepEqual(compiled.result.value.markers,['Media','Captions','Export']);
  await request('exec',{session_id:s.session_id,code:'await goto_url('+JSON.stringify(url)+')'});
  console.log('PASS: signed single-file Official Action executes in real Chrome against fixture DOM');
 }

 const footprintPath=path.join(env.WEBHELM_LOCAL_ROOT,'footprint.json');
 const footprint=await wait(async()=>{
   if(!fs.existsSync(footprintPath))return null;
   const value=JSON.parse(fs.readFileSync(footprintPath,'utf8'));
   return value.schema===1 && Number.isSafeInteger(value.observed_at) ? value:null;
 },'Extension footprint persisted locally');
 assert.equal(typeof footprint.active_chatgpt,'boolean');
 assert.equal(typeof footprint.window_focused,'boolean');
 assert.ok(!('messages' in footprint) && !('cookies' in footprint));
 console.log('PASS: actual Extension → daemon writes local activity footprint without an extra Session');

 // Interactive Session Helper: one managed leased Tab and the exact
 // ordinary Chrome Tab currently focused at helper invocation time.
 await request('workspace-create',{name:'WebHelm',pool_size:1,block_runtime_restart:false});
 const owned=await request('start',{url:url+'/design-site'});
 const userTarget=(await cdp('Target.createTarget',{url:url+'/caller-tab',background:true})).targetId;
 const userTab=await wait(async()=>{
   const tabs=await evaluate(sid,'chrome.tabs.query({}).then(ts=>ts.map(t=>({id:t.id,url:t.url,windowId:t.windowId,groupId:t.groupId})))');
   return tabs.find(t=>t.url===url+'/caller-tab')||null;
 },'ordinary user Tab');
 const originalUser={...userTab};
 await cdp('Target.activateTarget',{targetId:userTarget});
 const focus=await evaluate(sid,'chrome.windows.getLastFocused({windowTypes:["normal"]}).then(w=>({id:w.id,focused:w.focused}))');
 const focusedTab=await evaluate(sid,'chrome.tabs.query({active:true}).then(t=>t.map(x=>({id:x.id,url:x.url,windowId:x.windowId})))');
 console.log('FOCUS_CHECK',JSON.stringify({focus,focusedTab}));
 const enter=await request('exec',{session_id:owned.session_id,code:'await helpers.design_mode.enter()'});
 assert.equal(enter.ok,true,JSON.stringify(enter));
 assert.equal(enter.value.session_id,owned.session_id);
 assert.equal(enter.value.tab2_id,userTab.id);
 assert.notEqual(enter.value.tab1_id,userTab.id);
 const status=await request('exec',{session_id:owned.session_id,code:'await helpers.design_mode.status()'});
 assert.equal(status.value.active,true);
 assert.equal((await request('exec',{session_id:owned.session_id,code:'await helpers.design_mode.enter()'})).value.alreadyActive,true);
 assert.equal((await evaluate(sid,'chrome.tabs.get('+userTab.id+')')).splitViewId>=0,true);
 console.log('PASS: Session Helper selects the real active user Tab without a caller Tab ID');

 // Extension menu remains the human escape hatch. Check real popup UI and
 // click its Exit button, not an internal browser-management RPC.
 const popupTarget=(await cdp('Target.createTarget',{
   url:'chrome-extension://'+EXTENSION_ID+'/popup.html',background:true,
 })).targetId;
 const popupSid=(await cdp('Target.attachToTarget',{targetId:popupTarget,flatten:true})).sessionId;
 const exitPresent=await wait(async()=>{
   try{return await evaluate(popupSid,'[...document.querySelectorAll("button")].some(b=>b.title.startsWith("Exit Design Mode"))');}
   catch{return false}
 },'Extension menu Exit Design Mode button');
 assert.equal(exitPresent,true);
 assert.equal(await evaluate(popupSid,'[...document.querySelectorAll("button")].some(b=>b.title.startsWith("Design Mode: pair"))'),false);
 await evaluate(popupSid,"document.querySelector('button[title^=\\\"Exit Design Mode\\\"]').click()");
 await wait(async()=>{
   const state=await request('exec',{session_id:owned.session_id,code:'await helpers.design_mode.status()'});
   return state.ok&&state.value.active===false;
 },'Extension Exit Design Mode action');
 await wait(async()=>{
   try{return !(await evaluate(popupSid,'[...document.querySelectorAll("button")].some(b=>b.title.startsWith("Exit Design Mode"))'))}
   catch{return false}
 },'Extension menu hides Exit after release');
 const restored=await evaluate(sid,'chrome.tabs.get('+userTab.id+')');
 assert.equal(restored.groupId,originalUser.groupId);
 assert.equal(restored.url,originalUser.url);
 assert.equal(restored.splitViewId,-1);
 await cdp('Target.closeTarget',{targetId:popupTarget});
 console.log('PASS: Extension menu Exit restores the original Tab without stopping its Session');

 await cdp('Target.activateTarget',{targetId:owned.target_id});
 await assert.rejects(request('exec',{
   session_id:owned.session_id,code:'await helpers.design_mode.enter()'
 }),/itself|managed/);
 console.log('PASS: active managed Session Tab is never accepted as a user companion');

 await cdp('Target.activateTarget',{targetId:userTarget});
 const reenter=await request('exec',{session_id:owned.session_id,code:'await helpers.design_mode.enter()'});
 assert.equal(reenter.ok,true,JSON.stringify(reenter));
 assert.equal(reenter.value.tab2_id,userTab.id);
 await request('stop',{session_id:owned.session_id});
 const restoredAfterStop=await evaluate(sid,'chrome.tabs.get('+userTab.id+')');
 assert.equal(restoredAfterStop.groupId,originalUser.groupId);
 assert.equal(restoredAfterStop.splitViewId,-1);
 assert.equal(restoredAfterStop.url,originalUser.url);
 await cdp('Target.closeTarget',{targetId:userTarget});
 console.log('PASS: Session Stop automatically unsplits and restores the user Tab');

 const idlePort=JSON.parse(fs.readFileSync(path.join(cfg,'settings.json'),'utf8')).idlePort;
 assert.ok(Number.isInteger(idlePort));
 const idleOrigin='http://127.0.0.1:'+idlePort;
 assert.equal(await (await fetch(idleOrigin+'/health')).text(),'webhelm-idle-v1');
 const before=await evaluate(sid,'chrome.tabs.query({}).then(t=>t.map(x=>({id:x.id,url:x.url,groupId:x.groupId,active:x.active})).sort((a,b)=>a.id-b.id))');
 const target=before.find(t=>t.url===url+'/');
 assert.ok(target,'resident tab exists');
 for(let i=0;i<2;i++){
  let ordinary;
  if(i===1){
   await request('workspace-create',{name:'Ordinary',pool_size:1,block_runtime_restart:true});
   ordinary=await request('start',{workspace:'Ordinary',url:url+'/ordinary'});
   assert.equal((await request('restart-state')).restart_allowed,false);
  }
  const nextVersion=JSON.parse(fs.readFileSync(path.join(releases[i+1],'package.json'))).version;
  const exited=once(daemon,'exit');
  let next;
  const upgrade=await upgradeRuntime({home,source:releases[i+1],latest:async()=>nextVersion,localCandidate:true,apply:false,force:i===1,
    ipc:({op,...args})=>request(op,args),verify:async()=>{
     await exited;
     if(i===0){
       const receipt=readHandoff(runtime,cfg);
       assert.equal(receipt.sessions.length,1);
       const nodeFile=path.join(runtime,'node-session-handoff.json'),rustFile=path.join(runtime,'session-handoff.json');
       fs.writeFileSync(rustFile,JSON.stringify({schema:1,chrome_pid:chrome.pid,sessions:receipt.sessions}),{flag:'wx',mode:0o600});
       fs.unlinkSync(nodeFile);
       transferEngineHandoff({runtime,configRoot:cfg,from:'rust',to:'node',chrome:{pid:chrome.pid,endpoint},count:1});
       assert.deepEqual(readHandoff(runtime,cfg).sessions,receipt.sessions);
       // The disposable CDP-override path intentionally has no managed PID.
       // Keep the real Chrome PID check in production, not the fixture.
       const converted=readHandoff(runtime,cfg);converted.chrome.pid=null;
       fs.writeFileSync(nodeFile,JSON.stringify(converted));
       console.log('PASS: Rust-shaped committed receipt converted without changing any Session or Tab identity');
     }
     next=await startDaemon();
     return {version:next.version,implementation:next.implementation,daemon:{pid:next.pid},managed_chrome:next.managed_chrome};
    }});
  assert.equal(upgrade.status,'upgraded',JSON.stringify(upgrade));assert.equal(upgrade.to,nextVersion);
  assert.equal(next.release_root,fs.realpathSync(currentRuntimePath(home)));
  assert.notEqual(next.pid,ping.pid);ping=next;
  assert.equal(JSON.parse(fs.readFileSync(path.join(cfg,'settings.json'),'utf8')).idlePort,idlePort);
  assert.equal(await (await fetch(idleOrigin+'/health')).text(),'webhelm-idle-v1');
  assert.equal(await evaluate(sid,'chrome.runtime.getManifest().version'),version,'Runtime upgrade must not reload Extension');
  const list=await request('list');assert.equal(list.session_count,1);assert.equal(list.sessions[0].session_id,s.session_id);assert.equal(list.sessions[0].target_id,s.target_id);
  assert.equal((await request('exec',{session_id:s.session_id,code:'await js("document.querySelector(\'#v\').value")'})).value,'preserved');
  const after=await evaluate(sid,'chrome.tabs.query({}).then(t=>t.map(x=>({id:x.id,url:x.url,groupId:x.groupId,active:x.active})).sort((a,b)=>a.id-b.id))');
  if(i===1){
   assert.deepEqual(after.find(t=>t.id===target.id),target,'Resident Tab, URL, group and active state unchanged');
   assert.ok(!list.sessions.some(x=>x.session_id===ordinary.session_id));
   // Remove the disposable ordinary group before comparing later Extension reloads.
   await request('workspace-delete',{name:'Ordinary'});
   const current=await evaluate(sid,'chrome.tabs.query({}).then(t=>t.map(x=>({id:x.id,url:x.url,groupId:x.groupId,active:x.active})).sort((a,b)=>a.id-b.id))');
   assert.deepEqual(current,before);
   console.log('PASS: forced upgrade preserves resident Session while ordinary Session is stopped');
  }else assert.deepEqual(after,before,'Tab, group and active state unchanged');
  console.log(JSON.stringify({handoff:i+1,session_id:s.session_id,target_id:s.target_id,tab_id:target.id,daemon_pid:ping.pid,chrome_pid:chrome.pid,tab_state_preserved:true}));
 }
 // The only managed Tab is leased. No legacy Idle-page migration is needed
 // for these synthetic later version labels, so no production HTTP host is used.
 const upgraded=await request('extension-upgrade');
 assert.equal(upgraded.updated,true);
 assert.equal(upgraded.version,ping.version);
 const replacement=await wait(async()=>(await cdp('Target.getTargets')).targetInfos.find(t=>t.type==='service_worker'&&t.url.includes(EXTENSION_ID)),'reloaded Extension worker');
 sid=(await cdp('Target.attachToTarget',{targetId:replacement.targetId,flatten:true})).sessionId;
 assert.equal(await evaluate(sid,'chrome.runtime.getManifest().version'),ping.version);
 assert.equal((await request('ping')).pid,ping.pid);
 const afterReload=await evaluate(sid,'chrome.tabs.query({}).then(t=>t.map(x=>({id:x.id,url:x.url,groupId:x.groupId,active:x.active})).sort((a,b)=>a.id-b.id))');
 assert.deepEqual(afterReload,before);
 assert.equal(await evaluate(sid,"chrome.tabs.query({}).then(t=>t.filter(x=>x.url.endsWith('/welcome.html')).length)"),0);
 assert.equal((await request('exec',{session_id:s.session_id,code:'await title()'})).value,'Node handoff fixture');
 console.log('PASS: independent Extension reload preserved daemon, Session and every Tab');
 const selectedProvider=process.env.WEBHELM_TEST_HEALAGENT_CODEX==='1'
  ? [process.execPath,path.join(repo,'skills/webhelm/scripts/healagent-codex.mjs')]
  : [process.execPath,provider];
 const result=await request('platform-run',{platform:'proof',action:'recover',session_id:s.session_id,healagent:selectedProvider});
 assert.equal(result.result.ok,true,JSON.stringify(result));
 assert.equal(result.result.healed,true);
 assert.deepEqual(result.result.value,{value:'recovered'});
 assert.equal((await request('exec',{session_id:s.session_id,code:'await js("document.querySelector(\'#v\').value")'})).value,'recovered');
 await assert.rejects(request('ask-user',{session_id:s.session_id,message:'obsolete handoff'}),/unknown op/);
 await assert.rejects(request('resume-user',{session_id:s.session_id,request_id:'obsolete'}),/unknown op/);
 assert.ok(!(await request('list')).sessions.some(x=>'user_action' in x));
 console.log('PASS: real browser HealAgent recovery requires no waiting-user Session');
 await request('stop',{session_id:s.session_id});
 const idleTabs=await evaluate(sid,'chrome.tabs.query({}).then(t=>t.map(x=>x.url))');
 assert.ok(idleTabs.some(url=>url.startsWith(idleOrigin+'/helm.html?')));
 console.log('PASS: persisted Idle port '+idlePort+' remains stable through upgrades, reload and Session release');
 console.log('PASS: real disposable Chrome retained original Session and Tab through two Node daemon handoffs');
}catch(error){
 console.error(error);console.error(fs.readFileSync(path.join(root,'daemon.log'),'utf8').slice(-5000));process.exitCode=1;
}finally{
 ws?.close();await stop(daemon);await stop(chrome);
 if(server)await new Promise(r=>server.close(r));
 fs.closeSync(browserLog);fs.closeSync(daemonLog);
 fs.rmSync(root,{recursive:true,force:true});
}
