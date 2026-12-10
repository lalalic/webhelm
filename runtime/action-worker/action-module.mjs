import {actionHelperRegistry} from './action-helpers.mjs';
import {loadRegisteredModule} from '../official-bundle.mjs';

// The Core resolves and validates the manifest. The worker loads only the
// exact selected file; its cache is scoped to this Session.
export async function executeActionModule({file,bundle,platform,action,helpers,config,log,verify=false,candidate,billingReservation,onRecovery,helperReceipts}) {
  const module=await loadRegisteredModule(file,platform,action,{bundle});
  const runner=verify?module.verify:(module.run||module.default);
  if(typeof runner!=='function')throw Error('Node action does not export a '+(verify?'verify':'run')+' function: '+platform+'/'+action);
  if(!verify&&helpers.ai?.healagent&&typeof module.verify!=='function')
    helpers.ai.healagent=async()=>{throw Error('HealAgent requires an Action verify() export');};
  const registry=verify?null:actionHelperRegistry(module.actionHelpers);
  const originalConfig=registry?structuredClone(config):null;
  let active=true;
  if(registry)helpers.action=registry.bind({helpers,config:originalConfig,log},()=>active);
  try{
    return await runner({helpers,config,log,billingReservation,...(verify?{result:candidate,helperReceipts:helperReceipts??{}}:{})});
  }catch(error){
    if(error.name==='HealAgentRequested'&&registry&&onRecovery){
      const handoff=JSON.parse(error.message);
      handoff.action_helpers=registry.tools();
      error.message=JSON.stringify(handoff);
      onRecovery({registry,config:originalConfig});
    }
    throw error;
  }finally{active=false;}
}
