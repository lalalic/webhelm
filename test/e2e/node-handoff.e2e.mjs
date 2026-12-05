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
import {chromeMajor,chromeLaunchArgs} from '../../runtime/chrome.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-handoff-live-'));
const daemonFile=fileURLToPath(new URL('../../runtime/node-daemon.mjs',import.meta.url));
const ext=stageExtension(path.join(root,'extension'));
const profile=path.join(root,'chrome');
const cfg=path.join(root,'config'),runtime=path.join(root,'runtime'),socket=path.join(runtime,'session-node.sock');
const platformDir=path.join(root,'platforms');
fs.mkdirSync(platformDir,{recursive:true});
const port=await new Promise((resolve,reject)=>{
 const s=net.createServer();s.once('error',reject);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});
});
const endpoint='http://127.0.0.1:'+port;
const exe=process.env.WEBHELM_TEST_CHROME||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const major=chromeMajor(exe);
const browserLog=fs.openSync(path.join(root,'browser.log'),'a'),daemonLog=fs.openSync(path.join(root,'daemon.log'),'a');
const chrome=spawn(exe,[...chromeLaunchArgs(profile,port,ext.path,major).slice(0,-1),'--headless=new','--disable-gpu','about:blank'],{stdio:['ignore',browserLog,browserLog]});
const env={...process.env,WEBHELM_CONFIG_ROOT:cfg,WEBHELM_LOCAL_ROOT:path.join(root,'local'),WEBHELM_RUNTIME_DIR:runtime,
 WEBHELM_SOCKET:socket,WEBHELM_LOCK:path.join(runtime,'session-node.lock'),WEBHELM_CDP_URL:endpoint,WEBHELM_EXTENSION_HOME:ext.path,
 WEBHELM_PLATFORM_DIR:platformDir,WEBHELM_PACKS_HOME:path.join(root,'packs'),WEBHELM_QUEUE_PAUSED:'1',
 WEBHELM_STATS_DISABLED:'1',WEBHELM_SITE_HEARTBEAT_POLL_MS:'600000',WEBHELM_SOURCE_MODE:'0'};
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
  const timer=setTimeout(()=>{c.destroy();reject(Error('IPC timeout '+op));},15000);
  c.setEncoding('utf8');c.on('connect',()=>c.write(JSON.stringify({op,...extra})+'\n'));
  c.on('data',chunk=>{data+=chunk;if(data.includes('\n')){clearTimeout(timer);c.destroy();const v=JSON.parse(data.split('\n')[0]);v.error?reject(Error(v.error)):resolve(v);}});
  c.on('error',e=>{clearTimeout(timer);reject(e)});
 });
}
async function startDaemon(){
 daemon=spawn(process.execPath,[daemonFile,'daemon'],{env,stdio:['ignore',daemonLog,daemonLog]});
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
 const sid=(await cdp('Target.attachToTarget',{targetId:worker.targetId,flatten:true})).sessionId;
 server=http.createServer((_req,res)=>{res.setHeader('content-type','text/html');res.end('<!doctype html><title>Node handoff fixture</title><input id="v" value="preserved">')});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const url='http://127.0.0.1:'+server.address().port;
 let ping=await startDaemon();
 await wait(()=>request('workspace-create',{name:'Resident',pool_size:2,block_runtime_restart:false}),'resident workspace');
 const s=await request('start',{workspace:'Resident',url});
 await wait(async()=>{const r=await request('exec',{session_id:s.session_id,code:'await title()'});return r.value==='Node handoff fixture'},'fixture title');
 const before=await evaluate(sid,'chrome.tabs.query({}).then(t=>t.map(x=>({id:x.id,url:x.url,groupId:x.groupId,active:x.active})).sort((a,b)=>a.id-b.id))');
 const target=before.find(t=>t.url===url+'/');
 assert.ok(target,'resident tab exists');
 for(let i=0;i<2;i++){
  const gate=await wait(async()=>{const r=await request('upgrade-prepare');return r.ready?r:null},'upgrade gate');
  assert.equal(gate.resident_sessions,1);
  const exited=once(daemon,'exit');
  assert.equal((await request('upgrade-commit')).stopping,true);
  await exited;
  const next=await startDaemon();
  assert.notEqual(next.pid,ping.pid);ping=next;
  const list=await request('list');assert.equal(list.session_count,1);assert.equal(list.sessions[0].session_id,s.session_id);assert.equal(list.sessions[0].target_id,s.target_id);
  assert.equal((await request('exec',{session_id:s.session_id,code:'await js("document.querySelector(\'#v\').value")'})).value,'preserved');
  const after=await evaluate(sid,'chrome.tabs.query({}).then(t=>t.map(x=>({id:x.id,url:x.url,groupId:x.groupId,active:x.active})).sort((a,b)=>a.id-b.id))');
  assert.deepEqual(after,before,'Tab, group and active state unchanged');
  console.log(JSON.stringify({handoff:i+1,session_id:s.session_id,target_id:s.target_id,tab_id:target.id,daemon_pid:ping.pid,chrome_pid:chrome.pid,tab_state_preserved:true}));
 }
 await request('stop',{session_id:s.session_id});
 console.log('PASS: real disposable Chrome retained original Session and Tab through two Node daemon handoffs');
}catch(error){
 console.error(error);console.error(fs.readFileSync(path.join(root,'daemon.log'),'utf8').slice(-5000));process.exitCode=1;
}finally{
 ws?.close();await stop(daemon);await stop(chrome);
 if(server)await new Promise(r=>server.close(r));
 fs.closeSync(browserLog);fs.closeSync(daemonLog);
 fs.rmSync(root,{recursive:true,force:true});
}
