// Private child-process service protocol. stdout is exclusively JSON lines.
import {createDemoService} from './demo.mjs';
import {createManagement} from './management.mjs';
import {decodeValue} from '../protocol/worker-wire.mjs';
import {randomUUID} from 'node:crypto';
import {PlatformQueueRegistry} from '../queue-registry.mjs';
import {resolveAction,resolveAutomaticAction,validateConfig,queueForAction,contractFor} from '../platforms.mjs';
import {LocalCredits,actionSucceeded,CREDIT_DB} from '../local-credits.mjs';
import {join,dirname} from 'node:path';
import {resolveHealagent} from '../webhelm-settings.mjs';
import {validateOutputSchema,validateOutput} from '../action-output.mjs';
import {startLocalFileServer} from '../local-file-server.mjs';
import {createSiteKeepaliveScheduler,heartbeatPageTitle} from '../site-keepalive.mjs';

const out=process.stdout.write.bind(process.stdout);
for(const method of ['log','info','debug','warn','error'])console[method]=(...args)=>process.stderr.write(args.map(String).join(' ')+'\n');
const send=value=>{
 const bytes=Buffer.from(JSON.stringify(value)+'\n');
 if(bytes.length>8_000_000)throw Error('Service frame too large');
 out(bytes);
};
const pending=new Map();
let serial=0;
function core(op,args={}){
 const id=++serial;
 return new Promise((resolve,reject)=>{
  pending.set(id,{resolve,reject});
  try{send({type:'callback',id,op,args});}catch(error){pending.delete(id);reject(error);}
 });
}
const root=process.env.WEBHELM_SERVICE_ROOT,platforms=process.env.WEBHELM_PLATFORM_DIR;
const isolated=process.env.WEBHELM_SERVICE_ISOLATED==='1',managed=process.env.WEBHELM_SERVICE_MANAGED==='1';
if(!root||!platforms||isolated===managed)throw Error('Explicit service mode required');
if(managed&&root!==join(process.env.WEBHELM_CONFIG_ROOT,'runtime'))throw Error('Managed runtime root mismatch');
const wallet=new LocalCredits(managed?CREDIT_DB:join(root,'credits.sqlite3'));
const gates=new Map();
const localFiles=new Map();
async function serialSession(id,fn){
 const previous=gates.get(id)||Promise.resolve();
 let release;
 const gate=new Promise(r=>release=r),tail=previous.then(()=>gate);
 gates.set(id,tail);
 await previous;
 try{return await fn()}finally{release();if(gates.get(id)===tail)gates.delete(id);}
}
function actionOutput(logs,value){
 const entries=Array.isArray(logs)?logs:[];
 const receipt=value===undefined?null:JSON.stringify(value);
 return (receipt!==null&&entries.at(-1)!==receipt?[...entries,receipt]:entries).join('\n').slice(-40000);
}
async function runAction(req,automatic=false,heartbeatSite=null){
 const {platform,action,config={}}=req;
 const auto=Boolean(req.auto_session);
 if(auto&&req.session_id)throw Error('Cannot combine caller and automatic Session');
 const started=auto?await core('start',{url:req.url,workspace:req.workspace}):{session_id:req.session_id};
 const sid=started.session_id;
 if(!sid)throw Error('platform run requires a session_id or auto_session');
 let result,cleanup;
 try{
  result=await serialSession(sid,async()=>{
   let reservation,logs=[];
   try{
    const resolved=automatic?resolveAutomaticAction(platform,action,{root:platforms}):resolveAction(platform,action,{root:platforms});
    validateConfig(platform,action,config,resolved.manifest);
    const metadata=contractFor(resolved.manifest,resolved.name);
    if(metadata.output!==undefined)validateOutputSchema(metadata.output);
    // Only trusted invocation policy or daemon environment supplies the
    // executable, never a published Action or its input/metadata.
    const healagent=heartbeatSite===null&&resolved.name.toLowerCase()!=='heartbeat'?resolveHealagent(settingsRoot,req.healagent):null;
    const credits=resolved.credits,heartbeat=heartbeatSite!==null||resolved.name.toLowerCase()==='heartbeat';
    if(!heartbeat)try{management.record(resolved,platform)}catch{}
    if(heartbeat&&credits!==0)throw Error('Heartbeat Actions must be free');
    if(!heartbeat)reservation=wallet.reserve(platform,resolved.name,credits);
    const r=await core('action',{session_id:sid,platform,action,file:resolved.file,config,metadata,healagent,heal_socket:process.env.WEBHELM_SERVICE_SOCKET});
    logs=r.logs||[];
    if(r.ok!==true)throw Error(r.error||'Action failed');
    const value=r.healed===true?r.wire_value:decodeValue(r.wire_value);
    if(metadata.output!==undefined)validateOutput(metadata.output,value);
    // Serialize before charging: incompatible receipts are failures.
    const stdout=actionOutput(logs,value);
    const title=heartbeatSite&&value?.status==='alive'?heartbeatPageTitle(await core('page-info',{session_id:sid}),heartbeatSite):'';
    const success=actionSucceeded(value,req.success,credits);
    const payment=heartbeat?{charged:0,balance:wallet.status().balance}:wallet.settle(reservation,success);
    reservation=null;
    return {ok:true,stdout,stderr:'',value,credits:payment,...(r.healed===true?{healed:true}:{}),...(heartbeatSite?{heartbeat_title:title}:{})};
   }catch(error){
    if(reservation)try{wallet.settle(reservation,false)}catch(e){console.error('Settlement requires review:',e.message)}
    return {ok:false,stdout:logs.join('\n').slice(-40000),stderr:'',error:error.name+': '+error.message};
   }
  });
 }finally{
  cleanup=auto?await core('stop',{session_id:sid}).catch(e=>({session_id:sid,release_error:e.message})):{caller_owned_session:true};
 }
 result.cleanup=cleanup;
 if(result.ok&&result.value&&typeof result.value==='object'&&!Array.isArray(result.value)){
  const reserved=new Set(['ok','stdout','stderr','value','error','cleanup','credits','healed']);
  for(const [name,value] of Object.entries(result.value))if(!reserved.has(name))result[name]=value;
 }
 return {platform,action,workspace_supported:started.workspace_supported??null,session_mode:auto?(result.healed===true?'auto_session_healed':'auto_session_no_self_heal'):'caller_owned_self_heal_capable',self_heal_capable:!auto||result.healed===true,result};
}

// The existing JS policy owns transaction-local callbacks and the exact
// persisted schema. Rust alone supplies scheduler ticks. Never start the
// Node DurableQueueCore scheduler in this process.
const registry=new PlatformQueueRegistry({platformsRoot:platforms,persistenceRoot:root,
 paused:true,failClosedSends:true,startSession:args=>core('start',args),stopSession:session_id=>core('stop',{session_id}),
 runAction:req=>runAction(req,true),logger:entry=>console.error(JSON.stringify(entry))});
await registry.start();
const settingsRoot=process.env.WEBHELM_SERVICE_SOCKET?dirname(dirname(process.env.WEBHELM_SERVICE_SOCKET)):root;
const management=createManagement({wallet,registry,core,managed,settingsRoot});
const demo=createDemoService({core,serialSession});
let closing=false;
const keepalive=createSiteKeepaliveScheduler({
 listSites:()=>core('site-list'),
 report:result=>core('site-report',result),
 canRun:async()=>!closing&&Boolean((await core('keepalive-capacity')).available>0),
 recover:async session_id=>{
  const result=await core('stop',{session_id}).catch(error=>{
   if(error.message.startsWith('unknown session_id:'))return {already_closed:true};
   throw error;
  });
  return result.returned_to_idle===true||result.already_closed===true;
 },
 run:async plan=>{
  if(resolveAutomaticAction(plan.platform,plan.action,{root:platforms}).credits>0)throw Error('Paid Action cannot be used as an automatic heartbeat');
  const outcome=await runAction({platform:plan.platform,action:plan.action,url:plan.url,auto_session:true,config:{}},true,plan.site.id);
  if(outcome.result.cleanup?.release_error)return {status:'release_error',releaseSessionId:outcome.result.cleanup.session_id};
  if(!outcome.result.ok)throw Error('Platform heartbeat action failed');
  return {...outcome.result.value,title:outcome.result.heartbeat_title};
 }
});
async function startLocal(file){
 const server=await startLocalFileServer(file);
 const id=randomUUID();
 localFiles.set(id,server);
 return {id,url:server.url};
}
async function closeLocal(id){
 const server=localFiles.get(id);
 if(server){await server.close();localFiles.delete(id);}
 return {ok:true};
}
const reservations=new Map();
function claim(){
 if(closing)return [];
 const claimed=[];
 for(const {instance:q} of registry.records.values()){
  const reserved=[...reservations.values()].filter(r=>r.queue===q).length;
  for(let n=reserved;n<q.concurrency;n++){
   if(reservations.size>=64)return claimed;
   const item=q.claim('rust-queue-worker-'+process.pid+'-'+randomUUID());
   if(!item)break;
   reservations.set(item.id,{queue:q,item,started:false});
   claimed.push(item.id);
  }
 }
 return claimed;
}
async function processClaim(id){
 const r=reservations.get(id);
 if(!r||r.started)throw Error('Unknown or already dispatched queue claim');
 r.started=true;
 const task=r.queue.process(r.item);
 r.queue.active.set(id,task);
 try{await task;return {ok:true};}
 finally{r.queue.active.delete(id);reservations.delete(id);}
}
async function handle(op,args){
 if(closing&&op!=='shutdown'&&op!=='queue-process')throw Error('Service shutting down');
 switch(op){
  case 'local-file-start':return startLocal(args.file);
  case 'local-file-close':return closeLocal(args.id);
  case 'keepalive-tick':return keepalive.tick({siteIds:args.siteIds??null});
  case 'ping':return {ok:true,implementation:'node-policy-service',pid:process.pid};
  case 'platform-cli-plan':{
   const resolved=resolveAction(args.platform,args.action,{root:platforms});
   validateConfig(args.platform,args.action,args.config,resolved.manifest);
   return {queue:(await queueForAction(args.platform,args.action))||null,idempotency_key:randomUUID()};
  }
  case 'platform-run':return runAction(args);
  case 'demo':return demo.demoRequest(args);
  case 'demo-dispose':return demo.dispose(args.session_id);
  case 'credits-status':return wallet.status();
  case 'stats-status':case 'stats-settings':case 'stats-tick':
  case 'credits-topup':case 'credits-refresh':case 'credits-import':
  case 'management-control':case 'management-cli':case 'official-tick':return management.handle(op,args);
  case 'queue-enqueue':return registry.enqueue(args);
  case 'queue-list':return registry.list();
  case 'queue-receipt':return registry.receipt(args.queue_id);
  case 'queue-cancel':return registry.cancel(args.queue_id);
  case 'queue-claim':return claim();
  case 'queue-process':return processClaim(args.id);
  case 'shutdown':
   closing=true;
   if(reservations.size)throw Error('Queue claims not drained');
   await registry.shutdown();await demo.close();await Promise.all([...localFiles.keys()].map(closeLocal));wallet.close();await management.close();return {ok:true};
  default:throw Error('Unknown service operation: '+op);
 }
}
let buffer=Buffer.alloc(0);
function receive(message){
 if(message.type==='callback-result'){
  const p=pending.get(message.id);if(!p)return;
  pending.delete(message.id);message.error?p.reject(Error(message.error)):p.resolve(message.value);return;
 }
 if(message.type!=='request'||!Number.isSafeInteger(message.id))throw Error('Invalid service message');
 void Promise.resolve().then(()=>handle(message.op,message.args||{})).then(
  value=>send({type:'response',id:message.id,value}),
  error=>send({type:'response',id:message.id,error:String(error.message||error)})
 ).catch(error=>{console.error(error);process.exit(1)});
}
process.stdin.on('data',chunk=>{
 try{
  buffer=Buffer.concat([buffer,chunk]);
  for(;;){
   const n=buffer.indexOf(10);
   if(n<0)break;
   if(n>=8_000_000)throw Error('Service frame too large');
   const line=buffer.subarray(0,n);buffer=buffer.subarray(n+1);
   receive(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(line)));
  }
  if(buffer.length>=8_000_000)throw Error('Service frame too large');
 }catch(error){console.error(error);process.exit(1)}
});
process.stdin.on('end',()=>process.exit(0));
send({type:'ready'});
