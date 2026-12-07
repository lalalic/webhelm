import net from 'node:net';
import {ASYNC_FD,createJsonChannel} from '../protocol/worker-wire.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';
import {createHelperSdk} from './helper-sdk.mjs';
import {createSyncClient} from '../protocol/sync-channel.mjs';
import {executeActionModule} from './action-module.mjs';
import {validateOutput} from '../action-output.mjs';
import {createVmExecution} from './session-execution.mjs';

const syncRequest=createSyncClient();
const runScope=new AsyncLocalStorage();
let pending=new Map(),serial=0,busy=false,executeVm;
const channel=createJsonChannel(new net.Socket({fd:ASYNC_FD,readable:true,writable:true}),onMessage,()=>process.exit(0));
const send=message=>channel.send(message);
function call(run,name,args) {
  const id=++serial;
  return new Promise((resolve,reject)=>{
    pending.set(id,{resolve,reject,run});
    send({type:'helper',run,id,name,args}).catch(error=>{
      pending.delete(id);reject(error);
    });
  });
}
function emitLog(run,line,stream='stdout'){
  void send({type:'log',run,line,stream}).catch(()=>process.exit(1));
}
function sdk(names,getRun){
  return createHelperSdk({
    names,call:(name,args)=>call(getRun(),name,args),
    sync:(name,args)=>syncRequest({run:getRun(),name,args}),
  });
}

function onMessage(msg){void receive(msg).catch(()=>process.exit(1));}
async function receive(msg){
  if(msg?.type==='helper-result'){
    const p=pending.get(msg.id);
    if(!p||p.run!==msg.run)return;
    pending.delete(msg.id);
    if(msg.error)p.reject(Error(msg.error));else p.resolve(msg.value);
    return;
  }
  if(msg?.type!=='run'||busy)return;
  busy=true;
  const {run,platform,action,config,resolved,names}=msg;
  let result;
  try{
    let value;
    if(msg.kind==='exec'){
      // Persistent helper aliases resolve against the invocation that called
      // them, not a mutable global token that a late callback could borrow.
      executeVm ||= createVmExecution({
        helpers:sdk(names,()=>runScope.getStore()),
        sessionId:msg.sessionId,
        log:(stream,line)=>emitLog(runScope.getStore(),line,stream),
      });
      value=await runScope.run(run,()=>executeVm(msg));
    }else{
      const helpers=sdk(names,()=>run);
      // A handoff terminates the Action invocation before an external Agent
      // uses the Session worker. No nested worker lock or continuation.
      if(msg.kind==='action')helpers.ai={healagent:async({error,context}={})=>{
        const request=new Error(JSON.stringify({error:String(error?.message??error??'Action recovery requested'),context:context??null}));
        request.name='HealAgentRequested';
        throw request;
      }};
      const log=(...items)=>emitLog(run,items.map(v=>typeof v==='string'?v:JSON.stringify(v)).join(' '));
      if(msg.kind==='verify')validateOutput(msg.output,msg.candidate);
      value=await executeActionModule({file:resolved.file,bundle:resolved.bundle,platform,action,helpers,config,log,verify:msg.kind==='verify',candidate:msg.candidate,billingReservation:msg.billingReservation});
    }
    result={type:'result',run,ok:true,value};
  }catch(error){
    result={type:'result',run,ok:false,error:{
      name:error?.name||'Error',message:String(error?.message||error),
      terminal:msg.kind==='exec'&&error?.code==='ERR_SCRIPT_EXECUTION_TIMEOUT',
    }};
  }
  busy=false;
  try{await send(result);}
  catch(error){
    await send({type:'result',run,ok:false,error:{name:'Error',message:'Worker result could not be serialized: '+error.message}}).catch(()=>process.exit(1));
  }
}
await send({type:'ready'});
