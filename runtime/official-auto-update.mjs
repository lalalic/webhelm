import {installedOfficialVersion,installAllOfficialActions,defaultRoot} from './registry-packs.mjs';
import {linkedOfficialCheckout} from './official-dev-link.mjs';

// The daemon owns periodic updates. Never install an unrequested catalog on a
// fresh device or refresh a version while its Session/queue is using it.
export function createOfficialActionsUpdater({
  installed=installedOfficialVersion,install=installAllOfficialActions,
  linked=()=>!!linkedOfficialCheckout(defaultRoot()),
  canActivate=()=>true,beginActivation=()=>{},endActivation=async()=>{},
  log=()=>{},intervalMs=300000,now=Date.now
}={}){
  let running=false,next=0;
  return {
    async tick(){
      if(running)return {status:'busy'};
      if(linked())return {status:'development_linked'};
      if(now()<next)return {status:'not_due'};
      const previous=installed();
      if(!previous||!canActivate())return {status:previous?'deferred':'not_installed'};
      running=true;next=now()+intervalMs;
      let activating=false;
      try{
        const result=await install({preserveSelection:true,beforeActivate(){
          // Downloads happen off the critical path. Recheck the exact installed
          // revision and idle state immediately before selecting the new tree.
          if(installed()!==previous||!canActivate())throw Error('Official Actions update deferred: runtime changed or busy');
          beginActivation();activating=true;
        }});
        if(activating){activating=false;await endActivation()}
        const status=result.alreadyInstalled?'current':'updated';
        if(status==='updated')log({status,from:previous,to:result.version,platforms:result.platforms});
        return {status,...result};
      }catch(error){
        log({status:'deferred',reason:String(error.message||error)});
        return {status:'deferred',reason:String(error.message||error)};
      }finally{
        if(activating)try{await endActivation()}catch(error){log({status:'refresh_failed',reason:String(error.message||error)})}
        running=false;
      }
    }
  };
}
