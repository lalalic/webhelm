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
let pending=new Map(),serial=0,busy=false,executeVm,recovery,activeRecovery;
const recoveryNamespace=Object.freeze({
  tools(){return recoveryForRun().tools();},
  invoke(name,input){return recoveryForRun().invoke(name,input);},
});
function recoveryForRun(){
  if(!activeRecovery||activeRecovery.run!==runScope.getStore())throw Error('Action Helpers require the active borrowed recovery Session');
  return activeRecovery.bound;
}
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
      if(!msg.borrowed)recovery=undefined;
      if(msg.borrowed){
        const active=()=>activeRecovery?.run===run;
        const helpers=sdk(names,()=>run);
        const log=(...items)=>emitLog(run,items.map(v=>typeof v==='string'?v:JSON.stringify(v)).join(' '));
        const attempt=recovery;
        const bound=attempt?attempt.registry.bind({helpers,config:attempt.config,log},active,(name,receipt)=>{
          // Keep only the latest schema-validated result per exported name.
          // The recovery Agent cannot supply or edit this verifier evidence.
          attempt.receipts.set(name,receipt);
        },name=>attempt.receipts.delete(name)):{
          tools:()=>[],invoke:async()=>{throw Error('No Action Helpers exported');},
        };
        activeRecovery={run,bound};
      }
      executeVm ||= createVmExecution({
        helpers:Object.assign(sdk(names,()=>runScope.getStore()),{action:recoveryNamespace}),
        sessionId:msg.sessionId,
        log:(stream,line)=>emitLog(runScope.getStore(),line,stream),
      });
      value=await runScope.run(run,()=>executeVm(msg));
    }else{
      const helperReceipts=msg.kind==='verify'&&recovery?.platform===platform&&recovery?.action===action
        &&recovery?.file===resolved.file?Object.fromEntries(recovery.receipts):{};
      recovery=undefined;
      const helpers=sdk(names,()=>run);
      // A handoff terminates the Action invocation before an external Agent
      // uses the Session worker. No nested worker lock or continuation.
      if(msg.kind==='action')helpers.ai={available:msg.healagentAvailable===true,healagent:async({error,context}={})=>{
        const request=new Error(JSON.stringify({error:String(error?.message??error??'Action recovery requested'),context:context??null}));
        request.name='HealAgentRequested';
        throw request;
      }};
      const log=(...items)=>emitLog(run,items.map(v=>typeof v==='string'?v:JSON.stringify(v)).join(' '));
      if(msg.kind==='verify')validateOutput(msg.output,msg.candidate);
      value=await executeActionModule({file:resolved.file,bundle:resolved.bundle,platform,action,helpers,config,log,verify:msg.kind==='verify',candidate:msg.candidate,billingReservation:msg.billingReservation,helperReceipts,onRecovery:value=>{recovery={...value,platform,action,file:resolved.file,receipts:new Map()};}});
    }
    result={type:'result',run,ok:true,value};
  }catch(error){
    result={type:'result',run,ok:false,error:{
      name:error?.name||'Error',message:String(error?.message||error),
      terminal:msg.kind==='exec'&&error?.code==='ERR_SCRIPT_EXECUTION_TIMEOUT',
    }};
  }
  activeRecovery=undefined;
  busy=false;
  try{await send(result);}
  catch(error){
    await send({type:'result',run,ok:false,error:{name:'Error',message:'Worker result could not be serialized: '+error.message}}).catch(()=>process.exit(1));
  }
}
await send({type:'ready'});
