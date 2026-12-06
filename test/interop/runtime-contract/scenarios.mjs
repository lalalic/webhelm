import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {poll} from './harness.mjs';
const provider=fileURLToPath(new URL('./provider.mjs',import.meta.url));
const denied=v=>typeof v?.error==='string'||v?.ok===false;
const accepted=v=>{assert.ok(!denied(v),JSON.stringify(v));return v;};
function fields(obj,names){return Object.fromEntries(names.map(k=>[k,obj[k]??null]));}
export async function scenarios({call,root,engine,platforms}){
 const results=[];
 async function check(name,fn){
  try{const observation=await fn();results.push({name,pass:true,observation});}
  catch(e){results.push({name,pass:false,error:e.message});}
 }
 const req=(op,args={})=>call({op,...args});
 const count=async()=>accepted(await req('list')).session_count;
 const page='data:text/html,'+encodeURIComponent('<title>Runtime contract</title><body>fixture</body>');
 const start=async()=>accepted(await req('start',{workspace:'WebHelm',url:page}));
 const exec=(sid,code)=>req('exec',{session_id:sid,code});
 const release=sid=>req('stop',{session_id:sid});
 const proof=path.join(platforms,'proof','actions','contract-fields.mjs');
 fs.writeFileSync(proof,"export async function run(){return {status:'completed',value:'payload',stdout:'payload stdout',error:'payload error',ok:true}}\n");
 fs.appendFileSync(path.join(platforms,'proof','manifest.yaml'),'\n  contract-fields:\n    path: actions/contract-fields.mjs\n    credits: 0\n');
 let session;
 try{
  await check('session.start-and-identity',async()=>{
   assert.equal(await count(),0);session=await start();
   assert.ok(session.session_id&&session.target_id);
   await poll(async()=>{const v=await exec(session.session_id,'await title()');return v.value==='Runtime contract'},'fixture title');
   const l=accepted(await req('list'));assert.equal(l.session_count,1);assert.equal(l.sessions[0].session_id,session.session_id);assert.equal(l.sessions[0].target_id,session.target_id);
   return fields(session,['workspace','url','workspace_supported']);
  });
  if(!session)throw Error('Session fixture could not be created: '+JSON.stringify(results));
  const sid=session.session_id,action=(name,config={},extra={})=>req('platform-run',{platform:'proof',action:name,session_id:sid,config,...extra});
  await check('session.exec-structured-and-stdout',async()=>{
   const r=accepted(await exec(sid,"console.log('contract log');\nawait title()"));
   assert.equal(r.value,'Runtime contract');assert.equal(r.stdout,'contract log');assert.equal(r.target_id,session.target_id);
   return fields(r,['ok','stdout','stderr','value']);
  });
  await check('session.exec-error',async()=>{
   const r=await exec(sid,"throw Error('contract exception')");
   assert.equal(r.ok,false);assert.match(r.error,/contract exception/);assert.equal(await count(),1);
   return {rejected:true,sessionRetained:true};
  });
  await check('session.heartbeat',async()=>{
   const a=accepted(await req('heartbeat',{session_id:sid}));assert.equal(a.session_id,sid);assert.equal(a.alive,true);assert.ok(a.last_used_at>0);
   return {alive:a.alive};
  });
  await check('session.webmcp-empty',async()=>{
   const r=accepted(await exec(sid,'await webmcp.tools()'));assert.deepEqual(r.value,[]);
   return {value:r.value};
  });
  await check('capacity-and-blocking-session',async()=>{
   const c=accepted(await req('capacity',{workspace:'WebHelm'}));assert.equal(c.leased,1);assert.ok(Number.isInteger(c.available));
   const r=accepted(await req('restart-state'));assert.equal(r.restart_allowed,false);assert.equal(r.blocking_session_count,1);assert.equal(r.blocking_lease_count,1);
   return fields(r,['restart_allowed','blocking_session_count','blocking_lease_count']);
  });
  await check('human-action.ask-resume-once',async()=>{
   const marker=path.join(root,'resumed');
   const a=accepted(await req('ask-user',{session_id:sid,message:'Review fixture',resume_command:[process.execPath,'-e','require("fs").appendFileSync('+JSON.stringify(marker)+',"done")']}));
   assert.equal(a.status,'waiting_user');assert.ok(a.request_id);
   const pending=(await req('list')).sessions[0].user_action;
   assert.equal(pending.request_id,a.request_id);assert.equal(pending.message,'Review fixture');assert.equal(pending.has_resume_command,true);assert.ok(!('command' in pending));
   assert.ok(denied(await req('ask-user',{session_id:sid,message:'duplicate'})));
   assert.ok(denied(await req('resume-user',{session_id:sid,request_id:'wrong'})));
   const r=accepted(await req('resume-user',{session_id:sid,request_id:a.request_id}));assert.equal(r.state,'resumed');
   assert.ok(denied(await req('resume-user',{session_id:sid,request_id:a.request_id})));
   assert.equal(fs.readFileSync(marker,'utf8'),'done');assert.equal((await req('list')).sessions[0].user_action,null);
   return {state:r.state,callbackCount:1,pending:false};
  });
  await check('action.normal-structured-result',async()=>{
   const r=await action('heal',{normal:true,message:'normal'});
   assert.equal(r.result?.ok,true,JSON.stringify(r));assert.deepEqual(r.result.value,{status:'completed',message:'normal'});assert.equal(r.result.cleanup.caller_owned_session,true);
   assert.equal(await count(),1);
   return {mode:r.session_mode,value:r.result.value,healed:r.result.healed??false};
  });
  await check('action.input-validation',async()=>{
   const r=await action('heal',{normal:true});
   assert.equal(r.result?.ok,false,JSON.stringify(r));
   assert.ok(r.result.error);
   assert.equal(await count(),1);
   return {rejected:true,sessionRetained:true};
  });
  await check('action.reserved-receipt-fields',async()=>{
   const r=await action('contract-fields');
   assert.equal(r.result?.ok,true,JSON.stringify(r));
   const expected={status:'completed',value:'payload',stdout:'payload stdout',error:'payload error',ok:true};
   assert.deepEqual(r.result.value,expected);
   assert.deepEqual(JSON.parse(r.result.stdout),expected);
   assert.equal(r.result.error,undefined);
   assert.equal(r.result.stderr,'');
   return {ok:r.result.ok,value:r.result.value,stdout:JSON.parse(r.result.stdout),status:r.result.status};
  });
  for(const reject_verify of [false,true])await check(reject_verify?'healagent.reject-invalid-verification':'healagent.original-session-and-tab',async()=>{
   const ready=path.join(root,'provider-ready-'+reject_verify),go=path.join(root,'provider-go-'+reject_verify),message='recovered-'+reject_verify;
   const pending=action('heal',{message,provider_ready:ready,provider_release:go,reject_verify},{healagent:[process.execPath,provider]});
   let r;
   try{
    const receipt=await poll(()=>fs.existsSync(ready)&&JSON.parse(fs.readFileSync(ready,'utf8')),'HealAgent entered',15000);
    assert.equal(receipt.session_id,sid);assert.equal(receipt.target_id,session.target_id);
    assert.equal(await count(),1,'HealAgent must not create another Session');
    assert.ok(denied(await req('stop',{session_id:sid})),'original Session must not be closed during recovery');
    assert.ok(denied(await exec(sid,'await title()')),'competing caller must not enter');
   }finally{fs.writeFileSync(go,'continue');r=await pending;}
   assert.equal(r.result?.ok,!reject_verify,JSON.stringify(r));
   if(!reject_verify){assert.equal(r.result.healed,true);assert.deepEqual(r.result.value,{status:'completed',message});}
   else assert.match(r.result.error,/verify|verification/i);
   const l=accepted(await req('list'));assert.equal(l.session_count,1);assert.equal(l.sessions[0].session_id,sid);assert.equal(l.sessions[0].target_id,session.target_id);
   assert.equal(accepted(await exec(sid,'await title()')).value,'Runtime contract');
   return {verified:!reject_verify,sessionCount:1,sessionPreserved:true,targetPreserved:true};
  });
  await check('session.stop-and-reuse',async()=>{
   const stopped=accepted(await release(sid));assert.equal(stopped.returned_to_idle,true);assert.equal(stopped.returned_tabs,1);assert.equal(await count(),0);
   const next=await start();
   try{assert.notEqual(next.session_id,sid);assert.equal(next.target_id,session.target_id);}
   finally{accepted(await release(next.session_id));}
   session=null;
   return {returned:stopped.returned_tabs,closed:stopped.closed_tabs,sessionCount:await count(),targetReused:true};
  });
  await check('session.unknown-id-rejected',async()=>{
   assert.ok(denied(await exec('missing-contract-session','await title()')));
   assert.ok(denied(await release('missing-contract-session')));
   return {rejected:true};
  });
  await check('queue.idempotency-and-cancel',async()=>{
   // Not-ready fixture: no external side effects and no message sent.
   const cfg={message:'queued fixture',group:'contract',idempotency_key:'contract-1',mergeable:false,ready_file:path.join(root,'absent'),output_file:path.join(root,'must-not-exist')};
   const submit=()=>req('queue-enqueue',{platform:'proof',queue:'delivery',config:cfg});
   const first=accepted(await submit());assert.ok(first.queue_id);
   const second=accepted(await submit());assert.equal(second.queue_id,first.queue_id);
   const clash=await req('queue-enqueue',{platform:'proof',queue:'delivery',config:{...cfg,message:'different'}});
   assert.ok(denied(clash));
   const receipt=accepted(await req('queue-receipt',{queue_id:first.queue_id}));
   assert.equal(receipt.queue_id,first.queue_id);
   const cancelled=await poll(async()=>{const r=await req('queue-cancel',{queue_id:first.queue_id});return r.state==='CANCELLED'?r:null;},'queue cancelled');
   assert.equal(cancelled.ok,true);assert.ok(!fs.existsSync(cfg.output_file));
   return {idempotent:true,conflictRejected:true,receiptSupported:!denied(receipt),cancelled:cancelled.state};
  });
  await check('queue.local-dom-delivery',async()=>{
   const ready=path.join(root,'queue-ready'),output=path.join(root,'queue-delivery.jsonl');
   fs.writeFileSync(ready,'go');
   const r=accepted(await req('queue-enqueue',{platform:'proof',queue:'delivery',config:{message:'contract delivery',group:'local',idempotency_key:'contract-delivery',mergeable:false,ready_file:ready,output_file:output}}));
   const receipt=await poll(async()=>{
    const v=accepted(await req('queue-receipt',{queue_id:r.queue_id}));
    if(v.state==='FAILED')throw Error('Fixture delivery failed: '+JSON.stringify(v));
    return v.state==='SENT'?v:null;
   },'local DOM delivery');
   assert.equal(receipt.attempts,1);
   assert.deepEqual(fs.readFileSync(output,'utf8').trim().split('\n').map(JSON.parse),[{message:'contract delivery',group:'local'}]);
   await poll(async()=>await count()===0,'queue Session release');
   return {state:receipt.state,attempts:receipt.attempts,deliveries:1,sessionCount:0};
  });
  await check('workspace.restart-tolerance',async()=>{
   const name='ContractResident';
   accepted(await req('workspace-create',{name,pool_size:1,block_runtime_restart:false}));
   let resident;
   try{
    resident=accepted(await req('start',{workspace:name,url:page}));
    const state=accepted(await req('restart-state'));
    assert.equal(state.restart_allowed,true);
    assert.equal(state.blocking_session_count,0);
    const a=accepted(await req('ask-user',{session_id:resident.session_id,message:'Review resident'}));
    assert.equal((await req('restart-state')).restart_allowed,false);
    accepted(await req('resume-user',{session_id:resident.session_id,request_id:a.request_id}));
    assert.equal((await req('restart-state')).restart_allowed,true);
    return {quiescentExempt:true,pendingHumanBlocks:true,resumedExempt:true};
   }finally{if(resident)accepted(await release(resident.session_id));accepted(await req('workspace-delete',{name}));}
  });
  await check('session.local-file-lifecycle',async()=>{
   const dir=path.join(root,'html');
   fs.mkdirSync(dir);
   const file=path.join(dir,'index.html');
   fs.writeFileSync(file,'<!doctype html><title>Contract local file</title>');
   const local=accepted(await req('start-local-file',{file,workspace:'WebHelm'}));
   try{
    await poll(async()=>{const r=await exec(local.session_id,'await title()');return r.value==='Contract local file'},'local file load');
    const u=new URL(local.url);assert.equal(u.hostname,'127.0.0.1');
    assert.equal((await fetch(local.url)).status,200);
   }finally{accepted(await release(local.session_id));}
   await assert.rejects(fetch(local.url,{signal:AbortSignal.timeout(2000)}));
   assert.equal(await count(),0);
   return {loaded:true,serverClosed:true};
  });
  await check('upgrade.admission-fence',async()=>{
   // Gate must reject both new Sessions and queue mutations, then release.
   const ready=await poll(async()=>{const r=await req('upgrade-prepare');return r.ready?r:null;},'upgrade prepare');
   assert.equal(ready.ok,true);
   try{
    const start=await req('start',{workspace:'WebHelm',url:page});assert.ok(denied(start));
    const queue=await req('queue-enqueue',{platform:'proof',queue:'delivery',config:{message:'fenced',group:'contract',idempotency_key:'fenced',mergeable:false,ready_file:path.join(root,'absent')}});
    assert.ok(denied(queue),'queue writes must be fenced during upgrade');
    return {startRejected:denied(start),queueRejected:denied(queue)};
   }finally{accepted(await req('upgrade-release'));}
  });
 }finally{if(session)await release(session.session_id).catch(()=>{});await req('stop-all').catch(()=>{});}
 return results;
}
