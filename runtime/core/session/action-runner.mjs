import {validateOutputSchema,validateOutput} from '../../action-output.mjs';
import {resolveAction,resolveAutomaticAction,validateConfig,contractFor} from '../../platforms.mjs';
import {localCredits,actionSucceeded} from '../../local-credits.mjs';
import {installationStats} from '../../installation-stats.mjs';
import {SessionDeadlineError} from '../../session-lifecycle.mjs';
export function createActionRunner({sessions,createSession,stopSession,makeExtendedHelpers,workerSupervisor}) {
/** Emit one canonical machine-readable action receipt as the final stdout line. */
function actionOutput(logs, value) {
  const entries=Array.isArray(logs)?logs:[];
  const receipt=value===undefined?null:JSON.stringify(value);
  const output=receipt!==null&&entries.at(-1)!==receipt?[...entries,receipt]:entries;
  return output.join('\n').slice(-40000);
}

async function runPlatform(req,automatic=false,onResult=null,keepAlive=false) {
  const platform=req.platform, action=req.action, config=req.config || {};
  const auto=Boolean(req.auto_session);
  const started=auto ? await createSession({url:req.url,workspace:req.workspace}) : {session_id:req.session_id};
  const sid=started.session_id;
  if (!sid) throw Error('platform run requires a session_id or auto_session');
  const session=sessions.get(sid);
  if (!session || session.poisoned || session.closing) throw Error(`unknown session_id: ${sid}`);
  let result, cleanup;
  session.inFlight++;
  try {
    result=await session.mutex.run(async()=>{
      if(session.poisoned||session.closing)throw Error('Session expired while waiting for platform action');
      const logs=[];
      let reservation;
      try {
        const resolved=automatic?resolveAutomaticAction(platform,action):resolveAction(platform,action);
        validateConfig(platform,action,config,resolved.manifest);
        const {output}=contractFor(resolved.manifest,resolved.name);
        if(output!==undefined)validateOutputSchema(output);
        const credits=resolved.credits;
        const heartbeat=keepAlive||resolved.name.toLowerCase()==='heartbeat';
        if(heartbeat&&credits!==0)throw Error('Heartbeat Actions must be free');
        if(!heartbeat)reservation=localCredits().reserve(platform,resolved.name,credits);
        const helpers=await makeExtendedHelpers(session);
        const actionTimeoutMs=Math.max(50,Math.min(300000,Number(process.env.WEBHELM_PLATFORM_TIMEOUT_MS)||180000));
        if(!heartbeat)try{installationStats().record(resolved,platform)}catch{/* Statistics never block an Action. */}
        const value=await workerSupervisor.run(session,{kind:'action',platform,action,config,resolved:{file:resolved.file}},helpers,logs,actionTimeoutMs);
        if(output!==undefined)validateOutput(output,value);
        // Keep the legacy stdout JSON receipt for NeoY/Relay callers, while
        // retaining the structured `value` for new integrations. Do not print
        // a duplicate receipt if the Action already logged its JSON result.
        const success=actionSucceeded(value,req.success,credits);
        const payment=heartbeat?{charged:0,balance:localCredits().status().balance}:localCredits().settle(reservation,success);
        // Optional internal observer runs while the Action's page is still leased.
        if(onResult) try { await onResult(helpers,value); } catch {}
        return {ok:true,stdout:actionOutput(logs,value),stderr:'',value,credits:payment};
      } catch(error) {
        if(error instanceof SessionDeadlineError)session.poisoned=true;
        if(reservation)try{localCredits().settle(reservation,false)}catch(settlement){console.warn('Local credits settlement requires review: '+settlement.message)}
        return {ok:false,stdout:logs.join('\n').slice(-40000),stderr:'',error:`${error.name}: ${error.message}`};
      }
    });
  } finally {
    session.inFlight--;session.last_used_at=Date.now();
    cleanup=auto ? await stopSession(sid).catch(e=>({session_id:sid,release_error:e.message})) : {caller_owned_session:true};
  }
  result.cleanup=cleanup;
  // Action completion/receipt semantics belong to the Platform, not this runner.
  if (result.ok && result.value && typeof result.value==='object' && !Array.isArray(result.value)) {
    const {ok,cleanup,credits,...fields}=result.value;
    Object.assign(result,fields);
  }
  return {platform,action,workspace_supported:started.workspace_supported??null,
    session_mode:auto?'auto_session_no_self_heal':'caller_owned_self_heal_capable',
    self_heal_capable:!auto,result};
}


return {actionOutput,runPlatform};
}
