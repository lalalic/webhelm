import {withWorkflowHelpers} from '../browser/workflow-helpers.mjs';

export function createSessionExecution({sessions,workerSupervisor}) {
  return {async execute(req) {
    const s=sessions.get(req.session_id);
    if(!s||s.closing||s.poisoned||(s.healing?!(s.healing==='provider'&&req.borrowed_session===true):req.borrowed_session===true))throw Error('unknown session_id: '+req.session_id+' (missing or closing)');
    s.inFlight++;
    try{return await s.mutex.run(async()=>{
      if(s.closing||s.poisoned||(s.healing?!(s.healing==='provider'&&req.borrowed_session===true):req.borrowed_session===true))throw Error('session closing or expired');
      s.last_used_at=Date.now();
      const logs=[],errors=[];
      const timeout=Math.max(30,Math.min(30000,Number(process.env.WEBHELM_SESSION_EXEC_TIMEOUT_MS)||30000));
      const receipt=()=>({session_id:s.session_id,workspace:s.workspace,target_id:s.targetId,stdout:logs.join('\n'),stderr:errors.join('\n')});
      try{
        const value=await workerSupervisor.run(s,{
          kind:'exec',sessionId:s.session_id,code:req.code,timeout,borrowed:s.healing==='provider'&&req.borrowed_session===true,
        // Workflow helpers never reach a HealAgent's borrowed Session.
        },s.healing?s.sessionHelpers:withWorkflowHelpers(s.sessionHelpers),logs,timeout,errors);
        if(s.poisoned)throw Error('Session expired during execution');
        return {...receipt(),ok:true,...value};
      }catch(error){
        return {...receipt(),ok:false,error:error.name+': '+error.message};
      }
    });}finally{s.inFlight--;s.last_used_at=Date.now();}
  }};
}
