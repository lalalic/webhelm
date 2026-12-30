import {profileView,createManagedProfile,deleteOtherProfile,renameOtherProfile} from './profile-management.mjs';
import {PROFILE_NAME,SHARED_CONFIG_ROOT} from '../../config-paths.mjs';
import {DEFAULT_PROFILE,lockSharedMaintenance,assertSharedMaintenanceAllowed} from '../../profile-selection.mjs';
import {readSettings,writeSettings,writeHealagent,setupView} from '../../webhelm-settings.mjs';
import {endedDesignSessions} from '../../session-lifecycle.mjs';
import {listActionCatalog,localPlatformCatalog,removeLocalPlatform} from '../../platforms.mjs';
import {listRegistryCatalog,installMarketplacePack,installOfficialPlatform,removeRegistryPack,installedRegistryCatalog} from '../../registry-packs.mjs';
import {listPublicCatalog,installPublicPack,removePublicPack,installedPublicCatalog} from '../../public-packs.mjs';
import {installationStats} from '../../installation-stats.mjs';
import {localCredits} from '../../local-credits.mjs';
import {writeFootprint} from '../../footprint.mjs';
import {workflowControl,workflowChatPage} from '../../workflow-control.mjs';
import {vaultControl} from '../../vault/vault-control.mjs';
export function createExtensionControl({state,sessions,pendingLeaseTabIds,extensionCall,heartbeatSession,stopSession,createSession,visibleSessions,getQueueRegistry,stopAllSessions,stopWorkspaceSessions,syncInstallationStats,prepareDelete}) {
// Toolbar Design Mode quick start. The Session is owned by Design Mode: when
// the user leaves Design Mode (Exit, Unsplit, closing a Tab) it is stopped.
async function startQuickDesign(design) {
  if(!createSession)throw Error('Design Mode quick start unavailable');
  const started=await createSession({url:design?.url||'about:blank'});
  const s=sessions.get(started.session_id);
  if(s)s.designOwned=true;
  try{
    await extensionCall(null,'workspace.control.heartbeat',{sessions:visibleSessions(),queue:(await getQueueRegistry()).list().items,profile:PROFILE_NAME});
    const data=await extensionCall(null,'workspace.control.design.quickAttach',{sessionId:started.session_id,design,profile:PROFILE_NAME});
    if(s)s.designWasEnabled=true;
    return {...data,profile:PROFILE_NAME};
  }catch(error){
    await stopSession(started.session_id).catch(()=>{});
    throw error;
  }
}
async function pollExtensionControl() {
  if (state.controlPollActive || state.shuttingDown || state.upgradePending || state.extensionUpdating || state.actionsActivating || process.env.WEBHELM_NO_PROFILE_EXTENSION_PROBE === '1') return;
  state.controlPollActive = true;
  try {
    // Extension records are authoritative only on successful contact. A
    // temporary RPC failure must never close user-owned browser sessions.
    const designSessionIds=await extensionCall(null,'workspace.control.design.sessions').catch(error=>{
      console.warn(`WebHelm Design Mode status unavailable: ${error.message}`);
      return null;
    });
    if (Array.isArray(designSessionIds)) {
      for (const id of designSessionIds) {
        try { heartbeatSession(id); } catch { /* Session already ended */ }
      }
      for (const s of endedDesignSessions(sessions.values(),designSessionIds)) {
        try { await stopSession(s.session_id); }
        catch(error){console.warn(`WebHelm Design Mode release failed for ${s.session_id}: ${error.message}`);}
      }
    }
    const controlResult = await extensionCall(null,'workspace.control.poll',{sessions:visibleSessions(),queue:(await getQueueRegistry()).list().items});
    // Compatible with an Extension not yet upgraded: legacy poll returns the
    // action (or null), while the new poll includes the activity footprint.
    if(controlResult?.footprint){
      try{writeFootprint(controlResult.footprint)}
      catch{/* A failed observation must not interfere with control actions. */}
    }
    const pendingAction = controlResult && Object.hasOwn(controlResult,'pendingAction')
      ? controlResult.pendingAction : controlResult;
    try{
      const stats=installationStats();
      const events=await extensionCall(null,'ads.collect',{installationId:stats.adIdentity(),ack:state.adViewAck,localUsage:stats.localUsage()});
      state.adViewAck=stats.recordAdViews(Array.isArray(events)?events:[]);
    }catch{/* Local ad analytics cannot interfere with control. */}
    if (!pendingAction) return;
    const {id,action,sessionId} = pendingAction;
    // Keep the status panel fresh while a lengthy Session stop waits for
    // browser navigation or an in-flight task.
    const controlHeartbeat=setInterval(()=>{
      extensionCall(null,'workspace.control.heartbeat',{sessions:visibleSessions(),queue:state.queueRegistry?.list().items||[]})
        .catch(error=>console.warn(`WebHelm control heartbeat: ${error.message}`));
    },3000);
    let response,releaseShared,finishDelete;
    try {
      if(['pack-install','pack-remove'].includes(action)){
        if(PROFILE_NAME!==DEFAULT_PROFILE)throw Error('Manage shared Action Packs in the default Profile');
        releaseShared=lockSharedMaintenance();assertSharedMaintenanceAllowed();
      }
      if(action==='profiles-list'){
        response={ok:true,data:profileView()};
      }else if(action==='profiles-create'){
        response={ok:true,data:await createManagedProfile(pendingAction.name)};
      }else if(action==='profiles-delete'&&pendingAction.name!==PROFILE_NAME){
        response={ok:true,data:await deleteOtherProfile(pendingAction.name)};
      }else if(action==='profiles-rename'&&pendingAction.name!==PROFILE_NAME){
        response={ok:true,data:await renameOtherProfile(pendingAction.name,pendingAction.newName)};
      }else if(action==='profiles-rename'||action==='profile-rename'){
        if(typeof pendingAction.newName!=='string')throw Error('Invalid Profile rename');
        finishDelete=await prepareDelete(pendingAction.newName);response={ok:true};
      }else if(action==='profile-delete'||action==='profiles-delete'){
        if(PROFILE_NAME===DEFAULT_PROFILE||!prepareDelete)throw Error('Default Profile cannot be deleted');
        finishDelete=await prepareDelete();response={ok:true,deleting:true};
      } else if (action === 'stop-all') {
        response = await stopAllSessions();
      } else if (action === 'stop-workspace') {
        response = await stopWorkspaceSessions(pendingAction.workspace);
      } else if (action === 'stop') {
        response = {ok:true,stopped:await stopSession(sessionId)};
      } else if (action === 'actions-catalog') {
        const local=listActionCatalog();
        const results=await Promise.allSettled([listRegistryCatalog(),listPublicCatalog()]);
        const packs=localPlatformCatalog(),registryErrors=[];
        for(const [index,result] of results.entries()){
          const registry=index===0?'Official':'Public';
          if(result.status==='fulfilled'){packs.push(...result.value.packs.map(p=>({...p,registry})));registryErrors.push(...result.value.errors.map(e=>({...e,error:registry+': '+e.error})))}
          else registryErrors.push({error:registry+': '+result.reason.message});
        }
        for(const [registry,installed] of [['Official',installedRegistryCatalog()],['Public',installedPublicCatalog()]]){
          for(const pack of installed)if(!packs.some(p=>p.registry===registry&&p.slug===pack.slug))packs.push({...pack,registry});
        }
        response={ok:true,data:{...local,packs,registryErrors}};
      } else if(action==='pack-install'){
        if(pendingAction.registry==='Public'){
          if(sessions.size||state.pendingSessionStarts||pendingLeaseTabIds.size||state.queueRegistry?.activeCount()||state.queueRegistry?.list().items.length)throw Error('Finish active Sessions and queued work before installing Actions');
          state.actionsActivating=true;state.queueRegistry?.setPaused(true);
          try{
            response={ok:true,data:await installPublicPack(pendingAction.slug,pendingAction.version,{platform:pendingAction.platform})};
            await state.queueRegistry?.refresh();
          }finally{state.actionsActivating=false;if(!state.shuttingDown&&!state.upgradePending&&process.env.WEBHELM_QUEUE_PAUSED!=='1')state.queueRegistry?.setPaused(false)}
        }
        else if(pendingAction.registry==='Official'){
          if(pendingAction.platform){
            if(sessions.size||state.pendingSessionStarts||pendingLeaseTabIds.size||state.queueRegistry?.activeCount()||state.queueRegistry?.list().items.length)throw Error('Finish active Sessions and queued work before installing Actions');
            state.actionsActivating=true;state.queueRegistry?.setPaused(true);
            try{
              response={ok:true,data:await installOfficialPlatform(pendingAction.slug,pendingAction.version,pendingAction.platform)};
              await state.queueRegistry?.refresh();
            }finally{state.actionsActivating=false;if(!state.shuttingDown&&!state.upgradePending&&process.env.WEBHELM_QUEUE_PAUSED!=='1')state.queueRegistry?.setPaused(false)}
          }else response={ok:true,data:await installMarketplacePack(pendingAction.slug,pendingAction.version)};
        }
        else throw Error('Unknown registry');
      } else if(action==='pack-remove'){
        // Downloaded removal preserves cached files. Only explicit Local removal
        // deletes its own directory. Never mutate during active work.
        if(sessions.size||state.pendingSessionStarts||pendingLeaseTabIds.size||state.queueRegistry?.activeCount()||state.queueRegistry?.list().items.length)throw Error('Finish active Sessions and queued work before removing Actions');
        state.actionsActivating=true;state.queueRegistry?.setPaused(true);
        try{
          const data=pendingAction.registry==='Official'?removeRegistryPack(pendingAction.slug,{platform:pendingAction.platform}):pendingAction.registry==='Public'?removePublicPack(pendingAction.slug,{platform:pendingAction.platform}):pendingAction.registry==='Local'&&pendingAction.slug===pendingAction.platform?removeLocalPlatform(pendingAction.platform):null;
          if(!data)throw Error('Unknown registry');
          await state.queueRegistry?.refresh();
          response={ok:true,data};
        }finally{state.actionsActivating=false;if(!state.shuttingDown&&!state.upgradePending&&process.env.WEBHELM_QUEUE_PAUSED!=='1')state.queueRegistry?.setPaused(false)}
      } else if (action === 'setup-status') {
        response={ok:true,data:setupView(readSettings(SHARED_CONFIG_ROOT))};
      } else if (action === 'setup-improve-enable' || action === 'setup-improve-disable') {
        response={ok:true,data:setupView(writeSettings(SHARED_CONFIG_ROOT,action==='setup-improve-enable'))};
      } else if (action === 'setup-healagent') {
        response={ok:true,data:setupView(writeHealagent(SHARED_CONFIG_ROOT,pendingAction.healagent))};
      } else if (action === 'design-start') {
        response={ok:true,data:await startQuickDesign(pendingAction.design)};
      } else if (action === 'workflows-chat') {
        const {runId,provider}=pendingAction;
        const chat=await startQuickDesign({provider,companionTabId:null,url:workflowChatPage(runId),workflow:{runId}});
        response={ok:true,data:{...workflowControl({action:'workflows-list'}),chat:{run_id:runId,...chat}}};
      } else if (action.startsWith('vault-')) {
        response={ok:true,data:vaultControl(pendingAction)};
      } else if (action.startsWith('workflows-')) {
        response={ok:true,data:workflowControl(pendingAction)};
      } else if (action === 'stats-status') {
        response={ok:true,data:{...installationStats().status(),localUsage:installationStats().localUsage()}};
      } else if (action === 'credits-status') {
        response={ok:true,data:await localCredits().status()};
      } else if (action === 'credits-topup') {
        response={ok:true,data:await localCredits().topup(pendingAction.cents)};
      } else if (action === 'credits-refresh') {
        response={ok:true,data:await localCredits().refresh()};
      } else if (action === 'queue-cancel') {
        response = (await getQueueRegistry()).cancel(pendingAction.queueId);
      } else {
        throw Error('Unknown extension control action');
      }
    } catch(error) {
      response = {ok:false,error:String(error?.message||error)};
    } finally {
      releaseShared?.();
      clearInterval(controlHeartbeat);
    }
    if(finishDelete){
      // On success the popup and daemon disappear. On failure the mailbox
      // remains available, so report the actual error instead of success.
      try{await finishDelete();}
      catch(error){await extensionCall(null,'workspace.control.complete',{id,response:{ok:false,error:error.message}});}
      return;
    }
    await extensionCall(null,'workspace.control.complete',{id,response});
    await extensionCall(null,'workspace.control.poll',{sessions:visibleSessions(),queue:state.queueRegistry?.list().items||[]});
  } catch(error) {
    console.warn(`WebHelm extension control sync failed: ${error.message}`);
  } finally {
    state.controlPollActive = false;
  }
}

return {pollExtensionControl};
}
