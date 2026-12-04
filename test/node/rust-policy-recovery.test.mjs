import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as sleep} from 'node:timers/promises';

const entry=fileURLToPath(new URL('../../runtime/service-worker/bridge.mjs',import.meta.url));
const platforms=fileURLToPath(new URL('../../crates/core/tests/fixtures/policy-platforms/',import.meta.url));
function launch(root,onCallback=()=>{},platformRoot=platforms){
 const child=spawn(process.execPath,[entry],{env:{...process.env,WEBHELM_SERVICE_ISOLATED:'1',WEBHELM_SERVICE_ROOT:root,WEBHELM_PLATFORM_DIR:platformRoot,WEBHELM_LOCAL_ROOT:join(root,'local'),WEBHELM_CONFIG_ROOT:join(root,'config'),WEBHELM_ACTIONS_HOME:join(root,'local'),WEBHELM_PACKS_HOME:''},stdio:['pipe','pipe','pipe']});
 let stderr='',serial=0;
 const waiting=new Map();
 let readyResolve,readyReject;
 const ready=new Promise((resolve,reject)=>{readyResolve=resolve;readyReject=reject});
 const done=once(child,'exit');
 const send=message=>child.stdin.write(JSON.stringify(message)+'\n');
 child.stderr.on('data',b=>{stderr+=b});
 child.stdin.on('error',()=>{});
 createInterface({input:child.stdout}).on('line',line=>{
  const m=JSON.parse(line);
  if(m.type==='ready')readyResolve();
  else if(m.type==='response'){
   const p=waiting.get(m.id);waiting.delete(m.id);
   if(p)m.error?p.reject(Error(m.error)):p.resolve(m.value);
  }else if(m.type==='callback')onCallback(m,send);
 });
 child.once('exit',()=>{
  const e=Error('service exited: '+stderr);
  readyReject(e);for(const p of waiting.values())p.reject(e);waiting.clear();
 });
 return {child,ready,done,request(op,args={}){
  return new Promise((resolve,reject)=>{const id=++serial;waiting.set(id,{resolve,reject});send({type:'request',id,op,args})});
 },async kill(){if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await done;}};
}

test('isolated policy service crash preserves queue idempotency, expired leases, retry budget and receipts', {timeout:15000},async t=>{
 const root=mkdtempSync(join(tmpdir(),'wh-policy-recovery-'));
 const children=[];
 t.after(async()=>{for(const c of children)await c.kill();rmSync(root,{recursive:true,force:true})});
 const config=(key,group)=>({idempotency_key:key,message:key,group,mergeable:false});
 const enqueue=(s,key,group)=>s.request('queue-enqueue',{platform:'proof',queue:'delivery',config:config(key,group)});
 const s1=launch(root);children.push(s1);await s1.ready;
 const a=await enqueue(s1,'a','same'),b=await enqueue(s1,'b','same'),c=await enqueue(s1,'c','other');
 const claims=await s1.request('queue-claim');
 assert.deepEqual(claims,[a.queue_id,c.queue_id]);
 // Crash the actual service after durable CHECKING claims, before
 // dispatch. No browser callbacks have been issued.
 await s1.kill();
 const dbPath=join(root,'queues/proof/delivery.sqlite3');
 let db=new DatabaseSync(dbPath);
 try{
  const rows=db.prepare('SELECT id,state,attempts FROM items ORDER BY seq').all();
  assert.deepEqual(rows.map(r=>[r.id,r.state,r.attempts]),[[a.queue_id,'CHECKING',0],[b.queue_id,'QUEUED',0],[c.queue_id,'CHECKING',0]]);
  // Advance persisted lease deadlines in this disposable fixture only.
  db.prepare("UPDATE items SET lease_until=0 WHERE state='CHECKING'").run();
 }finally{db.close();}
 const s2=launch(root);children.push(s2);await s2.ready;
 assert.equal((await enqueue(s2,'a','same')).queue_id,a.queue_id);
 assert.deepEqual(await s2.request('queue-claim'),[]);
 await sleep(150);
 assert.deepEqual(await s2.request('queue-claim'),[a.queue_id,c.queue_id]);
 await s2.kill();
 db=new DatabaseSync(dbPath);
 try{
  db.prepare("UPDATE items SET lease_until=0 WHERE state='CHECKING'").run();
 }finally{db.close();}
 const s3=launch(root);children.push(s3);await s3.ready;
 assert.deepEqual(await s3.request('queue-claim'),[b.queue_id]);
 db=new DatabaseSync(dbPath,{readOnly:true});
 try{
  const rows=db.prepare('SELECT id,state,attempts,receipt FROM items ORDER BY seq').all();
  assert.deepEqual(rows.map(r=>[r.state,r.attempts,r.receipt]),[['FAILED',2,'validate_interrupted'],['CHECKING',0,null],['FAILED',2,'validate_interrupted']]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM request_keys').get().n,3);
 }finally{db.close();}
 // Do not reuse the real production DB or dispatch stale sends. The
 // original policy's interrupted-SENDING retry contract is unchanged.
});

test('policy keepalive uses registered free Actions, real page title contract, capacity and pause rules', {timeout:15000},async t=>{
 const root=mkdtempSync(join(tmpdir(),'wh-policy-keepalive-'));
 const local=join(root,'platforms');
 for(const [name,credits] of [['free',0],['paid',1]]){
  const dir=join(local,name);
  mkdirSync(join(dir,'actions'),{recursive:true});
  writeFileSync(join(dir,'manifest.yaml'),`platform: ${name}\nurl_patterns: ["https://${name}.invalid/*"]\nkeep_alive:\n  action: heartbeat\n  interval_minutes: 5\nactions:\n  heartbeat:\n    path: actions/heartbeat.mjs\n    credits: ${credits}\n`);
  writeFileSync(join(dir,'actions/heartbeat.mjs'),"export async function run(){return {status:'alive'}}");
 }
 let sites=[{id:'https://free.invalid',url:'https://free.invalid',enabled:true,revision:1}],capacity=0;
 const reports=[],callbacks=[];
 let heartbeatStatus='alive';
 const service=launch(root,(m,send)=>{
  callbacks.push(m.op);
  let value;
  switch(m.op){
   case 'site-list':value=sites;break;
   case 'keepalive-capacity':value={available:capacity};break;
   case 'start':value={session_id:'fixture-session',workspace_supported:true};break;
   case 'action':assert.equal(m.args.action,'heartbeat');value={ok:true,wire_value:{status:heartbeatStatus},logs:[]};break;
   case 'page-info':value={url:'https://free.invalid/home',title:'Actual document title'};break;
   case 'stop':value={returned_to_idle:true};break;
   case 'site-report':reports.push(m.args);value={ok:true};break;
   default:assert.fail('unexpected callback '+m.op);
  }
  send({type:'callback-result',id:m.id,value});
 },local);
 t.after(async()=>{await service.kill();rmSync(root,{recursive:true,force:true})});
 await service.ready;
 assert.deepEqual(await service.request('keepalive-tick'),{deferred:true});
 assert.equal(callbacks.includes('start'),false);
 capacity=1;
 assert.equal((await service.request('keepalive-tick')).status,'alive');
 assert.equal(reports.at(-1).title,'Actual document title');
 assert.deepEqual(callbacks.slice(-7),['site-list','keepalive-capacity','start','action','page-info','stop','site-report']);
 assert.deepEqual(await service.request('keepalive-tick'),{idle:true});
 sites[0].revision=2;heartbeatStatus='login_required';
 assert.equal((await service.request('keepalive-tick')).status,'failed');
 assert.equal(reports.at(-1).reason,'login_required');
 assert.equal(reports.at(-1).paused,true);
 const before=callbacks.filter(x=>x==='action').length;
 assert.deepEqual(await service.request('keepalive-tick'),{idle:true});
 sites=[{id:'https://paid.invalid',url:'https://paid.invalid',enabled:true,revision:1}];
 assert.equal((await service.request('keepalive-tick')).status,'failed');
 assert.equal(callbacks.filter(x=>x==='action').length,before);
 assert.equal(reports.at(-1).paused,true);
 sites=[{id:'https://unsupported.invalid',url:'https://unsupported.invalid',enabled:true,revision:1}];
 assert.deepEqual(await service.request('keepalive-tick'),{idle:true});
 assert.equal(reports.at(-1).status,'unsupported');
 assert.equal(callbacks.filter(x=>x==='action').length,before);
 const wallet=await service.request('credits-status');
 assert.equal(wallet.balance,0);assert.deepEqual(wallet.history,[]);
 await service.request('shutdown');
});

test('interrupted SENDING keeps attempt budget and blocks next same-group item until terminal', {timeout:15000},async t=>{
 const root=mkdtempSync(join(tmpdir(),'wh-policy-sending-'));
 const children=[];
 t.after(async()=>{for(const c of children)await c.kill();rmSync(root,{recursive:true,force:true})});
 const config=key=>({idempotency_key:key,message:key,group:'same',mergeable:false});
 const enqueue=(s,key)=>s.request('queue-enqueue',{platform:'proof',queue:'delivery',config:config(key)});
 function interruptedService(){
  let notify;
  const sending=new Promise(resolve=>{notify=resolve});
  const service=launch(root,(m,send)=>{
   if(m.op==='action'&&m.args.action==='deliver'){
    // The action callback was dispatched, but its external outcome is
    // unknown. Leave it unanswered, then crash the actual policy process.
    notify(m.args);return;
   }
   let value;
   switch(m.op){
    case 'start':value={session_id:'fixture-send',workspace_supported:true};break;
    case 'action':assert.equal(m.args.action,'validate');value={ok:true,wire_value:{ready:true},logs:[]};break;
    case 'stop':value={returned_to_idle:true};break;
    default:assert.fail('unexpected callback '+m.op);
   }
   send({type:'callback-result',id:m.id,value});
  });
  children.push(service);return {service,sending};
 }
 const dbPath=join(root,'queues/proof/delivery.sqlite3');
 const inspect=()=>{
  const db=new DatabaseSync(dbPath,{readOnly:true});
  try{return db.prepare('SELECT id,state,attempts,receipt FROM items ORDER BY seq').all()}
  finally{db.close()}
 };
 const expire=()=>{
  const db=new DatabaseSync(dbPath);
  try{db.prepare("UPDATE items SET lease_until=0 WHERE state='SENDING'").run()}
  finally{db.close()}
 };
 const first=interruptedService();await first.service.ready;
 const a=await enqueue(first.service,'A'),b=await enqueue(first.service,'B');
 assert.deepEqual(await first.service.request('queue-claim'),[a.queue_id]);
 const p1=first.service.request('queue-process',{id:a.queue_id}).catch(e=>e);
 assert.equal((await first.sending).config.message,'A');
 assert.deepEqual(inspect().map(r=>[r.state,r.attempts]),[['SENDING',1],['QUEUED',0]]);
 await first.service.kill();await p1;
 expire();
 const second=interruptedService();await second.service.ready;
 assert.deepEqual(await second.service.request('queue-claim'),[]);
 assert.equal(inspect()[0].receipt,'send_interrupted');
 assert.equal((await enqueue(second.service,'A')).queue_id,a.queue_id);
 await sleep(150);
 assert.deepEqual(await second.service.request('queue-claim'),[a.queue_id]);
 const p2=second.service.request('queue-process',{id:a.queue_id}).catch(e=>e);
 assert.equal((await second.sending).config.message,'A');
 assert.deepEqual(inspect().map(r=>[r.state,r.attempts]),[['SENDING',2],['QUEUED',0]]);
 await second.service.kill();await p2;
 expire();
 const third=launch(root);children.push(third);await third.ready;
 assert.deepEqual(await third.request('queue-claim'),[b.queue_id]);
 assert.deepEqual(inspect().map(r=>[r.state,r.attempts,r.receipt]),[['FAILED',2,'send_interrupted'],['CHECKING',0,null]]);
 // The legacy policy allows one retry on an uncertain SENDING outcome.
 // This verifies bounded retry, not exactly-once external delivery.
});
