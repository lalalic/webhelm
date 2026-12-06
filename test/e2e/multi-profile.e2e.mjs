import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

const run=promisify(execFile);
const cli=fileURLToPath(new URL('../../bin/webhelm.mjs',import.meta.url));
const root=fs.mkdtempSync('/tmp/whp-e2e-');
const cfg=path.join(root,'cfg'),local=path.join(root,'local'),packs=path.join(root,'packs');
const env={...process.env,WEBHELM_CONFIG_ROOT:cfg,WEBHELM_LOCAL_ROOT:local,WEBHELM_PROFILE:'default',
 WEBHELM_ACTIONS_HOME:path.join(root,'actions'),WEBHELM_PACKS_HOME:packs,WEBHELM_SOURCE_MODE:'0',
 WEBHELM_MANAGED_BOOTSTRAP:'1',WEBHELM_MANAGED_HEADLESS:'1',WEBHELM_QUEUE_PAUSED:'1',
 WEBHELM_STATS_DISABLED:'1',WEBHELM_SITE_HEARTBEAT_POLL_MS:'600000',BROWSER_WORKSPACE_CDP_PORT:'24100'};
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
 await call('profile','create','work');
 assert.equal((await call('profile','status','work')).running,false);
 const a=await call('session','start','--url',url);
 const b=await call('session','start','--profile','work','--url',url);
 const [da,db]=await Promise.all([call('profile','status'),call('profile','status','work')]);
 assert.notEqual(da.daemon_pid,db.daemon_pid);
 assert.notEqual(da.managed_chrome.pid,db.managed_chrome.pid);
 assert.notEqual(da.managed_chrome.port,db.managed_chrome.port);
 assert.equal(da.managed_chrome.profile_dir,path.join(local,'chrome'));
 assert.equal(db.managed_chrome.profile_dir,path.join(local,'profiles/work/chrome'));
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
 const payload={op:'queue-enqueue',platform:'proof',queue:'new-turn',config:{idempotency_key:'same-key'}};
 const qa=await ipc('default',payload),qb=await ipc('work',payload);
 assert.notEqual(qa.queue_id,qb.queue_id);
 for(const [name,receipt,other] of [['default',qa,qb],['work',qb,qa]]){
  assert.equal((await ipc(name,{op:'queue-list'})).items.length,1);
  await assert.rejects(()=>ipc(name,{op:'queue-receipt',queue_id:other.queue_id}),/Unknown queue receipt/);
  await ipc(name,{op:'queue-cancel',queue_id:receipt.queue_id});
 }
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
 await call('session','stop',a.session_id);
 console.log('PASS: automatic Profile startup, independent browser cookies, Sessions and durable Queues, shared Actions and wallet, persistent ports and Chrome reuse; default unchanged');
}catch(error){
 for(const name of ['default','work']){
  for(const file of ['runtime/session-node.log','managed-chrome.log']){
   try{console.error(name,file,fs.readFileSync(path.join(config(name),file),'utf8').slice(-4000))}catch{}
  }
 }
 throw error;
}finally{
 for(const name of ['default','work'])killOwned(name,'daemon');
 await sleep(2000);
 for(const name of ['default','work'])killOwned(name,'chrome');
 server.close();
 await sleep(1000);
 fs.rmSync(root,{recursive:true,force:true});
}
