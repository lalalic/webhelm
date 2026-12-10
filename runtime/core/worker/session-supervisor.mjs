import {spawn} from 'node:child_process';
import {ASYNC_FD,SYNC_FD,createJsonChannel} from '../../protocol/worker-wire.mjs';
import {fileURLToPath} from 'node:url';
import {serveSyncChannel} from '../../protocol/sync-channel.mjs';
import {SessionDeadlineError} from '../../session-lifecycle.mjs';

const ENTRY=fileURLToPath(new URL('../../action-worker/session-process.mjs',import.meta.url));
export class ActionWorkerError extends Error {
  constructor(message){super(message);this.name='ActionWorkerError';}
}

// A worker is lazy and Session-scoped; it owns both the VM and loaded Actions. The Core continues to own browser
// capabilities, pending effects, lease release, and queue state and the Official billing service invocation.
export function createSessionSupervisor({entry=ENTRY}={}) {
  const workers=new Map();
  let serial=0;
  function create(session){
    const child=spawn(process.execPath,[entry],{
      stdio:['ignore','inherit','inherit','pipe','pipe'],
    });
    const worker={child,active:null,disposed:false,ready:false};
    const closed=new Promise(resolve=>child.once('close',resolve));
    const startupTimer=setTimeout(()=>terminate(new ActionWorkerError('Session worker startup exceeded 5000ms deadline')),5000);
    function settle(error,value){
      const active=worker.active;
      if(!active)return;
      worker.active=null;
      clearTimeout(active.timer);
      if(error)active.reject(error);else active.resolve(value);
    }
    function terminate(error){
      if(worker.disposed)return;
      worker.disposed=true;
      clearTimeout(startupTimer);
      session.poisoned=true;
      // Revoke before killing or returning; outstanding Core effects retain
      // their own accounting until they settle, even after the child exits.
      if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
      settle(error);
    }
    function current(run){
      const active=worker.active;
      if(!active||active.run!==run||worker.disposed||session.poisoned||session.closing||
        (active.payload.borrowed&&session.healing!=='provider'))
        throw Error('Action worker capability expired');
      return active;
    }
    function synchronous(msg){
      const active=current(msg.run);
      if(msg.name==='target_id'||msg.name==='targetId')return active.helpers[msg.name];
      if(msg.name==='events'&&active.names.has('events'))return active.helpers.events(...(msg.args||[]));
      throw Error('Unknown synchronous Action capability');
    }
    serveSyncChannel(child.stdio[SYNC_FD],synchronous,error=>terminate(new ActionWorkerError(error.message)));
    const channel=createJsonChannel(child.stdio[ASYNC_FD],onMessage,error=>terminate(new ActionWorkerError('Action worker disconnected: '+error.message)));
    function reply(message){
      if(worker.disposed)return;
      void channel.send(message).catch(error=>{
        // A non-serializable helper result is an ordinary helper error.
        if(message.type==='helper-result'&&!message.error){
          return channel.send({type:message.type,run:message.run,id:message.id,error:error.message})
            .catch(failure=>terminate(new ActionWorkerError(failure.message)));
        }
        terminate(new ActionWorkerError(error.message));
      });
    }
    const readOnly=new Set(['wait','sleep','page_info','wait_for_load','wait_for_element','current_tab','workspace_status','workspace_capacity','workspace_list','list_tabs','current_url','title']);
    async function handleHelper(msg){
      const base={type:'helper-result',run:msg.run,id:msg.id};
      let active;
      try{
        active=current(msg.run);
        if(!Array.isArray(msg.args))throw Error('Invalid Action helper arguments');
        if(session.healing&&['new_tab','close_tab','switch_tab','activate_tab'].includes(msg.name))throw Error('HealAgent cannot change Tab ownership');
        let fn,args=msg.args;
        if(msg.name==='webmcp.tools')fn=active.helpers.webmcp.tools;
        else if(msg.name==='webmcp.tool'){
          const [name,...rest]=args;args=rest;
          if(typeof name!=='string'||name==='tools')throw Error('Invalid WebMCP tool name');
          fn=active.helpers.webmcp[name];
        }else if(active.names.has(msg.name)&&msg.name!=='events')fn=active.helpers[msg.name];
        if(typeof fn!=='function')throw Error('Unknown Action capability');
        const effect=!readOnly.has(msg.name);
        if(effect)session.pendingEffects++;
        let value;
        try{value=await fn(...args);}finally{if(effect)session.pendingEffects--;}
        current(msg.run);
        reply({...base,value});
      }catch(error){reply({...base,error:String(error?.message||error)});}
    }
    function dispatch(){
      const active=worker.active;
      if(!active||!worker.ready||worker.disposed)return;
      const {run,payload,names,timeout}=active;
      active.timer=setTimeout(()=>terminate(new SessionDeadlineError(payload.kind==='exec'?'Session exec':'Platform action',timeout)),timeout);
      reply({type:'run',run,...payload,names:[...names]});
    }
    function onMessage(msg){
      if(msg?.type==='ready'&&!worker.ready){worker.ready=true;clearTimeout(startupTimer);dispatch();return;}
      if(msg?.type==='helper'){void handleHelper(msg);return;}
      const active=worker.active;
      if(!active||msg?.run!==active.run)return;
      if(msg.type==='log'&&typeof msg.line==='string'){(msg.stream==='stderr'?active.errors:active.logs).push(msg.line);return;}
      if(msg.type==='result'){
        if(msg.ok)settle(null,msg.value);
        else{
          const error=Error(msg.error?.message||'Action failed');
          error.name=msg.error?.name||'Error';
          if(msg.error?.terminal)terminate(error);else settle(error);
        }
      }
    }
    child.on('error',error=>terminate(new ActionWorkerError(error.message)));
    child.on('exit',(code,signal)=>terminate(new ActionWorkerError('Action worker exited: '+(signal||code))));
    worker.run=(payload,helpers,logs,timeout,errors=[])=>new Promise((resolve,reject)=>{
      if(worker.disposed||worker.active||session.poisoned||session.closing){reject(new ActionWorkerError('Action worker unavailable'));return;}
      const run=++serial;
      const names=new Set(Object.keys(helpers).filter(name=>typeof helpers[name]==='function'));
      worker.active={run,payload,helpers,logs,errors,names,resolve,reject,timeout,timer:null};
      dispatch();
    });
    worker.dispose=async()=>{
      if(!worker.disposed){
        worker.disposed=true;
        clearTimeout(startupTimer);
        settle(new ActionWorkerError('Action worker disposed'));
        if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
      }
      await closed;
    };
    workers.set(session,worker);
    return worker;
  }
  return {
    run(session,payload,helpers,logs,timeout,errors){
      return (workers.get(session)||create(session)).run(payload,helpers,logs,timeout,errors);
    },
    async dispose(session){await workers.get(session)?.dispose();workers.delete(session);},
    async disposeAll(){
      await Promise.all([...workers.values()].map(worker=>worker.dispose()));
      workers.clear();
    },
    killAll(){for(const {child} of workers.values())if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');},
  };
}
