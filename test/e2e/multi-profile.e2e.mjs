import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {connect} from '../../runtime/extension-direct-update.mjs';

const run=promisify(execFile);
const cli=fileURLToPath(new URL('../../bin/webhelm.mjs',import.meta.url));
const root=fs.mkdtempSync('/tmp/whp-e2e-');
const cfg=path.join(root,'cfg'),local=path.join(root,'local'),packs=path.join(root,'packs');
const env={...process.env,WEBHELM_CONFIG_ROOT:cfg,WEBHELM_LOCAL_ROOT:local,WEBHELM_PROFILE:'default',
 WEBHELM_ACTIONS_HOME:path.join(root,'actions'),WEBHELM_PACKS_HOME:packs,WEBHELM_SOURCE_MODE:'0',
 WEBHELM_MANAGED_BOOTSTRAP:'1',WEBHELM_MANAGED_HEADLESS:process.env.WEBHELM_TEST_VISIBLE==='1'?'0':'1',WEBHELM_QUEUE_PAUSED:'1',
 WEBHELM_STATS_DISABLED:'1',WEBHELM_SITE_HEARTBEAT_POLL_MS:'600000',WEBHELM_CHROME_GUARD_INTERVAL_MS:'1000',BROWSER_WORKSPACE_CDP_PORT:'24100'};
for(const key of ['WEBHELM_CDP_URL','BU_CDP_URL','WEBHELM_SOCKET','WEBHELM_LOCK','WEBHELM_RUNTIME_DIR','WEBHELM_EXTENSION_HOME','WEBHELM_PLATFORM_DIR','WEBHELM_NO_PROFILE_EXTENSION_PROBE'])delete env[key];
const site=path.join(env.WEBHELM_ACTIONS_HOME,'platforms','proof');
fs.mkdirSync(path.join(site,'actions'),{recursive:true});fs.mkdirSync(path.join(site,'queues'));
fs.writeFileSync(path.join(site,'manifest.yaml'),'platform: proof\nactions:\n  new-turn: actions/run.mjs\n  validate: actions/validate.mjs\n  read-cookie: actions/read.mjs\n');
fs.writeFileSync(path.join(site,'actions/run.mjs'),'export async function run(){return true}');
fs.writeFileSync(path.join(site,'actions/validate.mjs'),'export async function run(){return true}');
fs.writeFileSync(path.join(site,'actions/read.mjs'),'export async function run({helpers}){return await helpers.js("document.cookie")}');
fs.writeFileSync(path.join(site,'queues/new-turn.mjs'),"export default {action:'new-turn',validate:'validate',group:()=> 'same',title:()=> 'fixture'};");
const server=http.createServer((req,res)=>{res.writeHead(200,{'content-type':'text/html'});res.end('<title>Profile test</title><h1>Profile fixture</h1>')});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const url='http://127.0.0.1:'+server.address().port+'/';
async function call(...args){
 const result=await run(process.execPath,[cli,...args],{env,timeout:100000,maxBuffer:2000000});
 return JSON.parse(result.stdout.trim().split('\n').at(-1));
}
const config=name=>name==='default'?cfg:path.join(cfg,'profiles',name);
const socket=name=>path.join(config(name),'runtime/session-node.sock');
function ipc(name,request){
 return new Promise((resolve,reject)=>{
  const c=net.createConnection(socket(name));let data='';
  c.setTimeout(10000,()=>c.destroy(Error('IPC timeout')));
  c.on('error',reject);c.on('connect',()=>c.write(JSON.stringify(request)+'\n'));c.on('data',b=>{
   data+=b;if(data.includes('\n')){c.end();const result=JSON.parse(data.split('\n')[0]);result.error?reject(Error(result.error)):resolve(result)}
  });
 });
}
async function execute(name,sid,code){
 const file=path.join(root,'exec-'+name+'.mjs');fs.writeFileSync(file,code);
 return call('--profile',name,'session','exec',sid,'--code-file',file);
}
async function wait(fn,n=60){for(let i=0;i<n;i++){try{const v=await fn();if(v)return v}catch{}await sleep(250)}throw Error('fixture condition timed out')}
function killOwned(name,kind){
 try{
  const record=kind==='daemon'?Number(fs.readFileSync(path.join(config(name),'runtime/session-node.lock'),'utf8')):JSON.parse(fs.readFileSync(path.join(config(name),'managed-chrome.json'),'utf8')).pid;
  if(Number.isSafeInteger(record)&&record>1)process.kill(record,'SIGTERM');
 }catch(e){if(!['ENOENT','ESRCH'].includes(e.code))console.warn(e.message)}
}
try{
 const initial=await call('profile','list');assert.equal(initial.profiles.length,1);assert.equal(initial.profiles[0].profile_dir,path.join(local,'chrome'));
 await assert.rejects(()=>call('profile','create','work'),/Extension Advance/);
 const a=await call('session','start','--url',url);
 const first=await call('profile','status');
 async function profileRequest(port,action,name,newName,{waitForCompletion=true}={}){
  const client=await connect('http://127.0.0.1:'+port);
  try{
   const message=async(method,args={})=>client.evaluate('globalThis.browserWorkspaceManagerRpc('+JSON.stringify({method,args})+')');
   const accepted=await wait(async()=>{const result=await message('workspace.control.profileRequest',{action,name,...(newName?{newName}:{})});return result?.error?.message==='Another WebHelm operation is already running'?null:result},240);
   assert.equal(accepted.ok,true,JSON.stringify(accepted));
   if(!waitForCompletion)return accepted.result;
   return await wait(async()=>{const state=(await message('workspace.control.profileStatus')).result;return state?.lastResult?.id===accepted.result.id?state.lastResult:null},420);
  }finally{client.close()}
 }
 const created=await profileRequest(first.managed_chrome.port,'profiles-create','work');
 assert.equal(created.ok,true,JSON.stringify(created));
 assert.equal(created.data.profiles.find(p=>p.name==='work').running,true);
 const started=await call('profile','status','work');
 assert.equal(started.running,true);assert.ok(started.managed_chrome.pid);
 assert.equal(started.managed_chrome.profile_dir,path.join(local,'profiles/work/chrome'));
 const startedWorker=await connect('http://127.0.0.1:'+started.managed_chrome.port);
 try{
  const state=(await startedWorker.evaluate("globalThis.browserWorkspaceManagerRpc({method:'workspace.control.profileStatus'})")).result;
  assert.equal(state.connected,true);assert.equal(state.profile,'work');
 }finally{startedWorker.close()}
 console.log('PASS: create returns only after real Chrome, Runtime and Extension start, before any Session');

 const b=await call('session','start','--profile','work','--url',url);
 assert.equal(a.workspace,'WebHelm');assert.equal(b.workspace,'WebHelm - work');
 assert.equal((await call('--profile','work','capacity')).name,'WebHelm - work');
 const [da,db]=await Promise.all([call('profile','status'),call('profile','status','work')]);
 assert.notEqual(da.daemon_pid,db.daemon_pid);
 assert.notEqual(da.managed_chrome.pid,db.managed_chrome.pid);
 assert.notEqual(da.managed_chrome.port,db.managed_chrome.port);
 assert.equal(da.managed_chrome.profile_dir,path.join(local,'chrome'));
 assert.equal(db.managed_chrome.profile_dir,path.join(local,'profiles/work/chrome'));
 assert.equal(db.managed_chrome.pid,started.managed_chrome.pid);
 const ports=await call('profile','list');
 assert.equal(new Set(ports.profiles.flatMap(p=>[p.cdp_port,p.idle_port])).size,4);
 await wait(async()=>{const r=await execute('default',a.session_id,'await js("document.title")');return r.ok&&r.value==='Profile test'});
 await wait(async()=>{const r=await execute('work',b.session_id,'await js("document.title")');return r.ok&&r.value==='Profile test'});
 assert.equal((await execute('default',a.session_id,'await js("document.cookie=\'identity=default; path=/; max-age=3600\'; document.cookie")')).value,'identity=default');
 assert.equal((await execute('work',b.session_id,'await js("document.cookie")')).value,'');
 assert.equal((await execute('work',b.session_id,'await js("document.cookie=\'identity=work; path=/; max-age=3600\'; document.cookie")')).value,'identity=work');
 assert.equal((await execute('default',a.session_id,'await js("document.cookie")')).value,'identity=default');
 await assert.rejects(()=>execute('work',a.session_id,'await js("document.cookie")'),/not owned/);
 const x=await call('platform','run','proof','read-cookie','--profile','work','--session-id',b.session_id);
 assert.equal(x.result.value,'identity=work');
 const [wa,wb]=await Promise.all([call('credits','status'),call('credits','status','--profile','work')]);
 assert.equal(wa.id,wb.id);assert.equal(wa.balance,wb.balance);
 assert.equal(wa.history.length,0);assert.equal(wb.history.length,wb.available?1:0);
 const payload={op:'queue-enqueue',platform:'proof',queue:'new-turn',config:{idempotency_key:'same-key'}};
 const qa=await ipc('default',payload),qb=await ipc('work',payload);
 assert.notEqual(qa.queue_id,qb.queue_id);
 for(const [name,receipt,other] of [['default',qa,qb],['work',qb,qa]]){
  assert.equal((await ipc(name,{op:'queue-list'})).items.length,1);
  await assert.rejects(()=>ipc(name,{op:'queue-receipt',queue_id:other.queue_id}),/Unknown queue receipt/);
  await ipc(name,{op:'queue-cancel',queue_id:receipt.queue_id});
 }
 const blockedRename=await profileRequest(da.managed_chrome.port,'profiles-rename','work','blocked');
 assert.equal(blockedRename.ok,false);assert.match(blockedRename.error,/active Sessions|Queue work/);
 assert.equal(fs.existsSync(config('blocked')),false);
 assert.equal((await call('profile','status','work')).managed_chrome.pid,db.managed_chrome.pid);
 await assert.rejects(()=>call('profile','stop','work'),/active Sessions|Queue work/);
 await call('session','stop',b.session_id,'--profile','work');
 await wait(async()=>{try{return (await call('profile','stop','work')).status==='stopped'}catch{return false}});
 assert.equal((await call('profile','status','work')).running,false);
 const before=ports.profiles.find(p=>p.name==='work');
 const resumed=await call('session','start','--profile','work','--url',url);
 await wait(async()=>{const r=await execute('work',resumed.session_id,'await js("document.cookie")');return r.ok&&r.value==='identity=work'});
 const after=(await call('profile','list')).profiles.find(p=>p.name==='work');
 assert.equal(after.cdp_port,before.cdp_port);assert.equal(after.idle_port,before.idle_port);
 assert.equal((await call('profile','status','work')).managed_chrome.pid,db.managed_chrome.pid);
 assert.equal((await call('profile','status')).managed_chrome.pid,da.managed_chrome.pid);
 await call('session','stop',resumed.session_id,'--profile','work');
 // Chrome's CDP-loaded unpacked extension may disappear on process exit.
 // Verify unattended recovery, not a new CLI start which masks the bug.
 const meta=await (await fetch('http://127.0.0.1:'+before.cdp_port+'/json/version')).json();
 const ws=new WebSocket(meta.webSocketDebuggerUrl);
 await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject});
 ws.send(JSON.stringify({id:1,method:'Browser.close'}));await sleep(500);ws.close();
 await wait(async()=>{
  const state=JSON.parse(fs.readFileSync(path.join(config('work'),'managed-chrome.json'),'utf8'));
  if(state.pid===db.managed_chrome.pid||state.port!==before.cdp_port)return false;
  const tabs=await (await fetch('http://127.0.0.1:'+state.port+'/json/list',{signal:AbortSignal.timeout(1000)})).json();
  return tabs.some(t=>t.url?.startsWith('http://127.0.0.1:'+before.idle_port+'/helm.html?')&&new URL(t.url).searchParams.get('workspace')==='WebHelm - work');
 },160);
 const restored=await call('profile','start','work');
 assert.equal(restored.chrome_guard.status,'healthy');
 assert.notEqual(restored.managed_chrome.pid,db.managed_chrome.pid);
 assert.equal((await call('profile','status')).managed_chrome.pid,da.managed_chrome.pid);
 assert.equal((await call('profile','list')).profiles.find(p=>p.name==='work').idle_port,before.idle_port);
 console.log('PASS: browser process exit automatically restores Extension and named Group with persistent ports');
 await call('session','stop',a.session_id);
 // Any Profile's Advance page can list and distinguish the current Profile.
 async function advancePage(port,name){
  const meta=await(await fetch('http://127.0.0.1:'+port+'/json/version')).json();
  const ws=new WebSocket(meta.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});let id=0;
  const send=(method,params={},sessionId)=>new Promise((r,j)=>{
   const serial=++id,t=setTimeout(()=>j(Error('CDP '+method+' timeout')),7000);
   const on=e=>{const d=JSON.parse(e.data);if(d.id!==serial)return;ws.removeEventListener('message',on);clearTimeout(t);d.error?j(Error(d.error.message)):r(d.result)};
   ws.addEventListener('message',on);ws.send(JSON.stringify({id:serial,method,params,...(sessionId?{sessionId}:{})}));
  });
  const {targetId}=await send('Target.createTarget',{url:'chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/actions.html',background:true});
  try{
   const {sessionId}=await send('Target.attachToTarget',{targetId,flatten:true});
   const ev=async expression=>(await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},sessionId)).result?.value;
   await wait(()=>ev("!!document.querySelector('#profiles-tab')"));
   await ev("document.querySelector('#profiles-tab').click()");
   await wait(()=>ev("document.querySelector('.profile-row.current')?.dataset.profile === "+JSON.stringify(name)),240);
   assert.equal(await ev("document.querySelectorAll('.profile-row').length"),2);
   assert.equal(await ev("!!document.querySelector('[data-profile=default] button')"),false);
   assert.equal(await ev("document.querySelectorAll('[data-profile=work] button').length"),2);
   const blocked=await ev("chrome.runtime.sendMessage({method:'workspace.control.profileDelete',args:{profile:'work'}})");
   assert.equal(blocked.ok,false);
   await ev("document.querySelector('#profile-name').value='synthetic';document.querySelector('#profile-create-button').click()");
   assert.equal((await call('profile','list')).profiles.length,2);
  }finally{await send('Target.closeTarget',{targetId}).catch(()=>{});ws.close()}
 }
 await advancePage(da.managed_chrome.port,'default');
 await advancePage(before.cdp_port,'work');
 // Named Extension creates and starts another Profile, which can rename itself.
 const unused=await profileRequest(before.cdp_port,'profiles-create','unused');
 assert.equal(unused.ok,true,JSON.stringify(unused));
 const u=await call('profile','status','unused');assert.equal(u.running,true);
 await profileRequest(u.managed_chrome.port,'profiles-rename','unused','renamed',{waitForCompletion:false});
 const self=await wait(async()=>{
  const status=await call('profile','status','renamed');
  return status.running&&!fs.existsSync(path.join(config('renamed'),'profile-rename.json'))?status:null;
 },320);
 assert.equal(fs.existsSync(config('unused')),false);
 assert.equal(self.managed_chrome.port,u.managed_chrome.port);
 assert.notEqual(self.managed_chrome.pid,u.managed_chrome.pid);
 const selfClient=await connect('http://127.0.0.1:'+self.managed_chrome.port);
 try{await wait(async()=>{const state=(await selfClient.evaluate("globalThis.browserWorkspaceManagerRpc({method:'workspace.control.profileStatus'})")).result;return state.connected&&state.profile==='renamed'})}finally{selfClient.close()}
 assert.equal((await profileRequest(before.cdp_port,'profiles-delete','renamed')).ok,true);
 console.log('PASS: named Profile creates a real Chrome, self-renames and restarts, then is safely deleted');
 // Cross-profile rename preserves data, old CDP and idle ports, and migrates group.
 const oldPid=(await call('profile','status','work')).managed_chrome.pid;
 const renamed=await profileRequest(da.managed_chrome.port,'profiles-rename','work','worknew');
 assert.equal(renamed.ok,true,JSON.stringify(renamed));
 assert.equal(fs.existsSync(config('work')),false);assert.equal(fs.existsSync(path.join(local,'profiles/work')),false);
 await assert.rejects(()=>call('profile','status','work'),/Unknown or invalid Profile/);
 const renamedStatus=await call('profile','status','worknew');
 assert.equal(renamedStatus.running,true);assert.notEqual(renamedStatus.managed_chrome.pid,oldPid);
 assert.throws(()=>process.kill(oldPid,0),/ESRCH/);
 assert.equal(renamedStatus.managed_chrome.port,before.cdp_port);
 assert.equal((await call('profile','list')).profiles.find(p=>p.name==='worknew').idle_port,before.idle_port);
 const nextSession=await call('session','start','--profile','worknew','--url',url);
 assert.equal(nextSession.workspace,'WebHelm - worknew');
 await wait(async()=>{const r=await execute('worknew',nextSession.session_id,'await js("document.cookie")');return r.ok&&r.value==='identity=work'});
 await call('session','stop',nextSession.session_id,'--profile','worknew');
 const renamedWorker=await connect('http://127.0.0.1:'+before.cdp_port);
 try{
  const groups=(await renamedWorker.evaluate("globalThis.browserWorkspaceManagerRpc({method:'workspace.list'})")).result.workspaces;
  assert.ok(groups.some(g=>g.name==='WebHelm - worknew'));assert.ok(!groups.some(g=>g.name==='WebHelm - work'));
 }finally{renamedWorker.close()}
 console.log('PASS: cross-profile rename preserves cookies, CDP/Idle ports, migrates managed group and closes old Chrome; active rename denied');
 const removed=await profileRequest(da.managed_chrome.port,'profiles-delete','worknew');
 assert.equal(removed.ok,true,JSON.stringify(removed));
 await wait(()=>!fs.existsSync(config('worknew'))&&!fs.existsSync(path.join(local,'profiles/worknew')),160);
 assert.equal((await call('profile','list')).profiles.length,1);
 assert.equal((await call('profile','status')).managed_chrome.pid,da.managed_chrome.pid);
 await sleep(2000);assert.equal(fs.existsSync(config('worknew')),false);
 console.log('PASS: Advance lists both Profiles and highlights current, legacy mutation denied, synthetic click rejected, cross-Profile mailbox deletes only named Chrome and Runtime');
 console.log('PASS: automatic Profile startup, independent browser cookies, Sessions and durable Queues, shared Actions and wallet, persistent ports and Chrome reuse; default unchanged');
}catch(error){
 for(const name of ['default','work','unused','renamed','worknew','blocked']){
  for(const file of ['runtime/session-node.log','managed-chrome.log']){
   try{console.error(name,file,fs.readFileSync(path.join(config(name),file),'utf8').slice(-4000))}catch{}
  }
 }
 throw error;
}finally{
 for(const name of ['default','work','unused','renamed','worknew','blocked'])killOwned(name,'daemon');
 await sleep(2000);
 for(const name of ['default','work','unused','renamed','worknew','blocked'])killOwned(name,'chrome');
 server.close();
 await sleep(1000);
 fs.rmSync(root,{recursive:true,force:true});
}
