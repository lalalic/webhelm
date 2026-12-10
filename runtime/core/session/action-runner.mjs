import {SHARED_CONFIG_ROOT} from '../../config-paths.mjs';
import {resolveHealagent} from '../../webhelm-settings.mjs';
import {prepareHeal,recoverAction} from './healagent.mjs';
import {normalizeActionReceipt} from '../../action-sdk/action-receipt.mjs';
import {validateOutputSchema,validateOutput} from '../../action-output.mjs';
import {resolveAction,resolveAutomaticAction,validateConfig,contractFor} from '../../platforms.mjs';
import {officialBilling} from '../../local-credits.mjs';
import {installationStats} from '../../installation-stats.mjs';
import {SessionDeadlineError} from '../../session-lifecycle.mjs';
export function actionDeadline(requested, fallback=process.env.WEBHELM_PLATFORM_TIMEOUT_MS) {
  if(requested===undefined)return Math.max(50,Math.min(300000,Number(fallback)||180000));
  if(!Number.isSafeInteger(requested)||requested<1000||requested>1200000)throw Error("Action timeout must be 1000..1200000 ms");
  return requested;
}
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
  const timeout=actionDeadline(req.timeout_ms);
  const auto=Boolean(req.auto_session);
  const started=auto ? await createSession({url:req.url,workspace:req.workspace}) : {session_id:req.session_id};
  const sid=started.session_id;
  if (!sid) throw Error('platform run requires a session_id or auto_session');
  const session=sessions.get(sid);
  if (!session || session.poisoned || session.closing || session.healing) throw Error(`unknown session_id: ${sid}`);
  let result, cleanup, healed=false;
  session.inFlight++;
  try {
    const logs=[];
    let reservation,billing;
    try{
      let resolved,metadata,helpers,credits,heartbeat,value,handoff,lease,providerArgv;
      await session.mutex.run(async()=>{
        if(session.poisoned||session.closing||session.healing)throw Error('Session expired or healing');
        resolved=automatic?resolveAutomaticAction(platform,action):resolveAction(platform,action);
        validateConfig(platform,action,config,resolved.manifest);
        metadata=contractFor(resolved.manifest,resolved.name);
        if(metadata.output!==undefined)validateOutputSchema(metadata.output);
        credits=resolved.bundle?resolved.credits:0;heartbeat=keepAlive||resolved.name.toLowerCase()==='heartbeat';
        providerArgv=heartbeat?null:resolveHealagent(SHARED_CONFIG_ROOT,req.healagent);
        if(heartbeat&&credits!==0)throw Error('Heartbeat Actions must be free');
        if(!heartbeat&&resolved.bundle&&credits>0){
          billing=await officialBilling(resolved.file);
          if(!billing)throw Error('Update Official Actions to enable paid Actions');
          reservation=billing.store.reserve(platform,resolved.name,credits);
        }
        helpers=await makeExtendedHelpers(session);
        if(!heartbeat)try{installationStats().record(resolved,platform)}catch(error){console.warn("Action statistics write failed: "+error.message)}
        try{value=await workerSupervisor.run(session,{kind:'action',platform,action,config,healagentAvailable:Boolean(providerArgv),resolved:{file:resolved.file,bundle:resolved.bundle},billingReservation:reservation},helpers,logs,timeout);}
        catch(error){
          if(error.name!=='HealAgentRequested')throw error;
          if(!providerArgv){throw Error(JSON.parse(error.message).error);}
          lease=prepareHeal(session);handoff=error;
        }finally{
          if(helpers.show_progress&&!session.poisoned&&!session.closing)await helpers.show_progress(null).catch(()=>{});
        }
        if(!handoff){
          if(metadata.output!==undefined){value=normalizeActionReceipt(value);validateOutput(metadata.output,value);}
          if(onResult)try{await onResult(helpers,value)}catch{}
        }
      });
      if(handoff){
        value=await recoverAction({session,lease,req,providerArgv,resolved,metadata,logs,billingReservation:reservation,error:handoff,helpers,workerSupervisor});
        healed=true;
        if(onResult)try{await onResult(helpers,value)}catch{}
      }
      const payment=reservation?billing.store.finalize(reservation):{charged:0,balance:null};
      result={ok:true,...(healed?{healed:true}:{}),stdout:actionOutput(logs,value),stderr:'',value,credits:payment};
    }catch(error){
      if(error instanceof SessionDeadlineError)session.poisoned=true;
      let payment;
      if(reservation)try{payment=billing.store.finalize(reservation)}catch(settlement){console.warn('Local credits settlement requires review: '+settlement.message)}
      result={ok:false,stdout:logs.join('\n').slice(-40000),stderr:'',error:error.name+': '+error.message,...(payment?.charged?{credits:payment}:{})};
    }
  } finally {
    session.inFlight--;session.last_used_at=Date.now();
    cleanup=auto ? await stopSession(sid).catch(e=>({session_id:sid,release_error:e.message})) : {caller_owned_session:true};
  }
  result.cleanup=cleanup;
  // Action completion/receipt semantics belong to the Platform, not this runner.
  if (result.ok && result.value && typeof result.value==='object' && !Array.isArray(result.value)) {
    const reserved=new Set(['ok','stdout','stderr','value','error','cleanup','credits','healed']);
    for(const [name,value] of Object.entries(result.value))if(!reserved.has(name))result[name]=value;
  }
  return {platform,action,workspace_supported:started.workspace_supported??null,
    session_mode:auto?(healed?'auto_session_healed':'auto_session_no_self_heal'):'caller_owned_self_heal_capable',
    self_heal_capable:!auto||healed,result};
}


return {actionOutput,runPlatform};
}
