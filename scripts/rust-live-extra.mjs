// Extra read-only and disposable-resource checks for the borrowed live Chrome.
// Never change the user's Keep Alive registrations or real wallet.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,writeFile,readdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {request} from '../runtime/core/ipc/client.mjs';
import {resolveAction} from '../runtime/platforms.mjs';

if(process.env.WEBHELM_RUST_ONLY!=='1'||process.env.WEBHELM_MVP_ALLOW_SEND!=='1')
 throw Error('Explicit Rust live gate required');
assert.equal((await request({op:'ping'})).implementation,'rust-development');
const evidence=process.env.WEBHELM_MVP_EVIDENCE_DIR;
const records=[];
const call=(op,fields={})=>request({op,...fields});
async function check(name,fn){
 try{const result=await fn();records.push({name,status:'PASS',result});}
 catch(error){records.push({name,status:'FAIL',error:error.message});}
 console.log(JSON.stringify({extra:records.at(-1)}));
 await writeFile(join(evidence,'extra-checks.json'),JSON.stringify(records,null,2),{mode:0o600});
}
const scratch=join(process.env.WEBHELM_RUNTIME_DIR,'fixture-site');
await mkdir(scratch,{mode:0o700});
await writeFile(join(scratch,'index.html'),'<title>Rust Live HTML</title><script src="app.js"></script>');
await writeFile(join(scratch,'app.js'),"document.title='Rust Live Relative JS';");
await check('local-file',async()=>{
 const s=await call('start-local-file',{file:join(scratch,'index.html')});
 try{
  const x=await call('exec',{session_id:s.session_id,code:'await wait_for_load();\nawait title()'});
  assert.equal(x.value,'Rust Live Relative JS');
  return {url:s.url,title:x.value};
 }finally{assert.equal((await call('stop',{session_id:s.session_id})).returned_to_idle,true);}
});
await check('workspace-capacity',async()=>{
 const name='Rust Live '+randomUUID().slice(0,8);
 let created=false,s;
 try{
  await call('workspace-create',{name,pool_size:3,show_in_menu:false});created=true;
  const before=await call('capacity',{workspace:name});
  assert.equal(before.available,3);
  s=await call('start',{workspace:name,url:'data:text/html,<title>Rust Live Workspace</title>'});
  const held=await call('capacity',{workspace:name});
  assert.equal(held.available,2);
  await assert.rejects(call('workspace-delete',{name,force:true}),/active or pending Rust leases/);
  await call('workspace-resize',{name,pool_size:2});
  assert.equal((await call('capacity',{workspace:name})).available,1);
  assert.equal((await call('stop',{session_id:s.session_id})).returned_to_idle,true);s=null;
  return {before:before.available,held:held.available,resize:1};
 }finally{
  if(s)await call('stop',{session_id:s.session_id});
  if(created)assert.equal((await call('workspace-delete',{name})).deleted,true);
 }
});
await check('durable-receipts',async()=>{
 const files=(await readdir(evidence)).filter(n=>n.startsWith('WEBHELM_MVP_')&&n.endsWith('.json'));
 const m=JSON.parse(await readFile(join(evidence,files.at(-1)),'utf8'));
 assert.equal(m.pass,true);
 const receipts=await Promise.all(m.mvp3.queue_ids.map(queue_id=>call('queue-receipt',{queue_id})));
 for(const r of receipts){assert.equal(r.state,'SENT');assert.ok(Number.isSafeInteger(r.attempts)&&r.attempts>=1);assert.equal(r.receipt,'send-clicked');}
 return receipts;
});
await check('native-design-mode',async()=>{
 const files=(await readdir(evidence)).filter(n=>n.startsWith('WEBHELM_MVP_')&&n.endsWith('.json'));
 const m=JSON.parse(await readFile(join(evidence,files.at(-1)),'utf8'));
 assert.equal(m.pass,true);
 const s=await call('start-local-file',{file:join(scratch,'index.html')});
 try{
  const r=await call('live-test-design-probe',{session_id:s.session_id,thread_url:m.thread_url});
  assert.equal(r.split?.active,true);
  return r;
 }finally{
  const remaining=(await call('list')).sessions.some(x=>x.session_id===s.session_id);
  if(remaining)assert.equal((await call('stop',{session_id:s.session_id})).returned_to_idle,true);
 }
});
for(const [platform,url] of [['youtube','https://studio.youtube.com/'],['xhs','https://creator.xiaohongshu.com/'],['x','https://x.com/'],['tiktok','https://www.tiktok.com/'],['wechat-channels','https://channels.weixin.qq.com/']]){
 await check('heartbeat:'+platform,async()=>{
  const action=resolveAction(platform,'heartbeat',{root:process.env.WEBHELM_PLATFORM_DIR});
  assert.equal(action.credits,0,'Paid heartbeat not permitted');
  const s=await call('start',{workspace:'WebHelm',url});
  try{
   const r=await call('platform-run',{platform,action:'heartbeat',session_id:s.session_id,config:{}});
   assert.equal(r.result?.ok,true,JSON.stringify(r.result));
   assert.equal(r.result.credits?.charged,0);
   const info=await call('exec',{session_id:s.session_id,code:'await page_info()'});
   assert.equal(info.ok,true);
   const page=info.value;
   assert.ok(['alive','login_required','unknown'].includes(r.result.value?.status),'Unexpected heartbeat result');
   return {authentication:r.result.value.status,title:page?.title,origin:page?.url?new URL(page.url).origin:null,charged:0};
  }finally{assert.equal((await call('stop',{session_id:s.session_id})).returned_to_idle,true);}
 });
}
await check('isolated-wallet',async()=>{
 const r=await call('credits-status');assert.equal(r.balance,0);assert.ok(r.history.every(x=>x.credits===0),"Nonzero credit usage in isolated test wallet");assert.deepEqual(r.pending,[]);
 return {balance:r.balance,history:r.history.length};
});
await check('no-leaks',async()=>{
 assert.equal((await call('list')).session_count,0);
 assert.deepEqual((await call('queue-list')).items,[]);
 return {sessions:0,queue:0};
});
if(records.some(x=>x.status==='FAIL'))process.exitCode=1;
