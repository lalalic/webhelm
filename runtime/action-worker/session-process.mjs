import net from 'node:net';
import fs from 'node:fs';
import {once} from 'node:events';
import {ASYNC_FD,createJsonChannel} from '../protocol/worker-wire.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';
import {createHelperSdk} from './helper-sdk.mjs';
import {createSyncClient} from '../protocol/sync-channel.mjs';
import {executeActionModule} from './action-module.mjs';
import {createVmExecution} from './session-execution.mjs';

const win=process.platform==='win32';
const asyncPipe=win?net.createConnection(process.env.WEBHELM_WORKER_ASYNC_PIPE):new net.Socket({fd:ASYNC_FD,readable:true,writable:true});
if(win)await once(asyncPipe,'connect');
const syncRequest=createSyncClient(win?fs.openSync(process.env.WEBHELM_WORKER_SYNC_PIPE,'r+'):undefined);
const runScope=new AsyncLocalStorage();
let pending=new Map(),serial=0,busy=false,executeVm;
const channel=createJsonChannel(asyncPipe,onMessage,()=>process.exit(0));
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
      const log=(...items)=>emitLog(run,items.map(v=>typeof v==='string'?v:JSON.stringify(v)).join(' '));
      value=await executeActionModule({file:resolved.file,platform,action,helpers,config,log});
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
