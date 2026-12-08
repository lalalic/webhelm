import {CLI_WORKSPACE} from '../../config-paths.mjs';
import crypto from 'node:crypto';
import {startLocalFileServer} from '../../local-file-server.mjs';
import {sameIdleUrl,staleSession,withinDeadline,SessionDeadlineError} from '../../session-lifecycle.mjs';
export function createSessionManager({state,sessions,targets,pendingLeaseTabIds,connectBrowser,defaultWorkspaceName,Mutex,extensionSupported,acquireIdentityLease,attach,sidFor,makeExtendedHelpers,extensionCall,visibleSessions,removeInitScripts,leaseMutex,delay,disposeSessionWorker}) {
async function createSession(req={}) {
  if(state.upgradePending||state.extensionUpdating||state.actionsActivating)throw Error('WebHelm Runtime or Actions are updating; retry Session start');
  state.pendingSessionStarts++;
  try {
  const browser=await connectBrowser();
  const sid=crypto.randomBytes(8).toString('hex');
  const s={session_id:sid, workspace:req.workspace||await defaultWorkspaceName(), targetId:null,
    rootTargetId:null, workspaceSupported:false,targets:new Set(), attachments:new Map(), eventDisposers:new Map(),
    leasedTabs:new Map(), idleUrls:new Map(), initScripts:new Map(), mutex:new Mutex(), events:[], sessionHelpers:null,
    inFlight:0, pendingEffects:0, closing:false, poisoned:false, last_used_at:Date.now(), snapshotGeneration:0, snapshotTargetId:null};
  let targetId,lease;
  try {
    if(req.file!==undefined){
      if(req.url!==undefined)throw Error('--file and --url are mutually exclusive');
      s.localFileServer=await startLocalFileServer(req.file);
      req={...req,url:s.localFileServer.url};
    }
    if(await extensionSupported()) {
      ({lease,targetId}=await acquireIdentityLease(s));
      s.leasedTabs.set(targetId,lease.tabId);
      s.idleUrls.set(targetId,lease.idleUrl);
      s.workspaceSupported=true;
    } else {
      if(process.env.WEBHELM_NO_PROFILE_EXTENSION_PROBE!=='1')throw Error('Managed WebHelm Extension unavailable; refusing unmanaged Tab allocation');
      ({targetId}=await browser.send('Target.createTarget',{url:'about:blank'}));
    }
    s.targetId=targetId;
    s.rootTargetId=targetId;
    await attach(s,targetId);
    if(req.url && req.url!=='about:blank')await browser.send('Page.navigate',{url:req.url},sidFor(s,targetId));
    else if (lease) await browser.send('Page.navigate',{url:'about:blank'},sidFor(s,targetId));
    const h=await makeExtendedHelpers(s);
    s.sessionHelpers=h;
    sessions.set(sid,s);
    if(lease)pendingLeaseTabIds.delete(lease.tabId);
    return {session_id:sid,workspace:s.workspace,target_id:targetId,
      url:req.url||'about:blank',workspace_supported:!!lease};
  }catch(error){
    await s.localFileServer?.close();
    if(lease){
      try{await extensionCall(s,'workspace.release',{name:s.workspace,tabId:lease.tabId});}
      catch{if(targetId)await browser.send('Target.closeTarget',{targetId}).catch(()=>{});}
      finally{pendingLeaseTabIds.delete(lease.tabId);}
    }else if(targetId)await browser.send('Target.closeTarget',{targetId}).catch(()=>{});
    throw error;
  }
  } finally { state.pendingSessionStarts--; }
}

// Agent-driven Design Mode uses the same Extension Split View operation as
// the per-Session popup button. The daemon owns the Session and sends an
// authoritative ownership snapshot before asking Chrome to split.
async function enableDesignMode(s,tabId) {
  const ownerTabId=s.leasedTabs.get(s.rootTargetId);
  if(!Number.isSafeInteger(ownerTabId))
    throw Error('Design Mode requires a verified WebHelm Session Tab');
  // Use the explicit two-Tab primitive for ALL agent-initiated binding.
  // An older Extension must reject the unknown RPC, not silently select
  // an unrelated active ChatGPT tab.
  const split=await bindDesignTabs(ownerTabId,tabId);
  s.designWasEnabled=true;
  return split;
}

function requireCliDesignSession(id) {
  const s=sessions.get(id);
  if(!s || s.workspace!==CLI_WORKSPACE || s.closing || s.poisoned)
    throw Error('No active WebHelm Session: '+id);
  return s;
}

async function startDesignMode(req) {
  if(!Number.isSafeInteger(req.tab_id)||req.tab_id<=0)
    throw Error('Design Mode requires an explicit companion --tab-id');
  if(req.file!==undefined&&req.url!==undefined)throw Error('--file and --url are mutually exclusive');
  const raw=String(req.url||'');
  let url;
  if(req.file===undefined){
    try { url=new URL(raw); } catch { throw Error('Design Mode requires a valid site URL'); }
    if(url.protocol!=='https:' && !(url.protocol==='http:' &&
        ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))
      throw Error('Design Mode requires HTTPS (or local HTTP)');
  }
  const started=await createSession({workspace:CLI_WORKSPACE,...(req.file!==undefined?{file:req.file}:{url:url.href})});
  const s=requireCliDesignSession(started.session_id);
  s.designOwned=true;
  s.designUrl=started.url;
  try {
    const split=await enableDesignMode(s,req.tab_id);
    return {...started,design_mode:true,split,site:started.url};
  } catch(error) {
    try { await stopSession(s.session_id); }
    catch(cleanup) { throw Error(error.message+'; Session rollback failed: '+cleanup.message); }
    throw error;
  }
}

async function attachDesignMode(id,tabId) {
  if(!Number.isSafeInteger(tabId)||tabId<=0)
    throw Error('Design Mode requires an explicit companion --tab-id');
  const s=requireCliDesignSession(id);
  const split=await enableDesignMode(s,tabId);
  return {session_id:id,design_mode:true,attached:true,split};
}

async function bindDesignTabs(tab1Id,tab2Id,expectedUrl=null) {
  if(!Number.isSafeInteger(tab1Id)||!Number.isSafeInteger(tab2Id)||
     tab1Id<=0||tab2Id<=0||tab1Id===tab2Id)
    throw Error('Design Mode requires two different Chrome Tab IDs');
  const lease=[...sessions.values()].find(s=>[...s.leasedTabs.values()].includes(tab1Id));
  if(lease&&lease.workspace!==CLI_WORKSPACE)
    throw Error('Design Mode cannot bind another application Workspace Session');
  // A newly created Session may precede the daemon's regular 3-second
  // poll. Push authoritative ownership before validating exact Tab IDs.
  await extensionCall(null,'workspace.control.heartbeat',{
    sessions:visibleSessions(),queue:state.queueRegistry?.list().items||[],
  });
  const result=await extensionCall(null,'workspace.control.design.bind',{tab1Id,tab2Id,expectedUrl});
  if(lease&&result.active)lease.designWasEnabled=true;
  return result;
}

async function resolveDesignTab(req) {
  if(req.sessionId){
    const s=requireCliDesignSession(req.sessionId);
    const tabId=s.leasedTabs.get(s.rootTargetId);
    if(!Number.isSafeInteger(tabId))throw Error('Session has no verified managed Chrome Tab');
    return {tab_id:tabId,session_id:s.session_id};
  }
  return extensionCall(null,'workspace.control.design.resolve',req);
}

async function unbindDesignTabs(bindingId) {
  if(typeof bindingId!=='string'||!bindingId.trim()||bindingId.length>128)
    throw Error('Valid Design Mode binding ID required');
  return extensionCall(null,'workspace.control.design.unbind',{bindingId});
}

async function stopDesignMode(id) {
  const s=requireCliDesignSession(id);
  const split=await extensionCall(null,'workspace.control.design.disable',{sessionId:id});
  if(!s.designOwned) return {session_id:id,design_mode:false,session_stopped:false,split};
  const stopped=await stopSession(id);
  return {session_id:id,design_mode:false,session_stopped:true,split,stopped};
}

async function designStatus() {
  const ids=await extensionCall(null,'workspace.control.design.sessions');
  const active=new Set(Array.isArray(ids)?ids:[]);
  const bindings=await extensionCall(null,'workspace.control.design.bindings');
  return {sessions:[...sessions.values()].filter(s=>s.workspace===CLI_WORKSPACE&&active.has(s.session_id))
    .map(s=>({session_id:s.session_id,url:s.designUrl||null,created_by_design:!!s.designOwned,
      last_used_at:s.last_used_at})),bindings};
}

async function targetUrl(browser,targetId) {
  const reply=await browser.send('Target.getTargetInfo',{targetId});
  return reply.targetInfo?.url||'';
}

async function confirmIdle(s,targetId){
  if(process.env.WEBHELM_NO_PROFILE_EXTENSION_PROBE==='1')return;
  const tabId=s.leasedTabs.get(targetId);
  // CDP URL commits before Chrome's Tab status settles. Never acknowledge
  // release until the Extension itself classifies this exact Tab as idle.
  for(let i=0;i<60;i++){
    const status=await extensionCall(null,'workspace.status',{name:s.workspace});
    if(status.idleTabIds?.includes(tabId))return;
    await delay(50);
  }
  throw Error('Extension idle readiness not confirmed; Session retained');
}
async function navigateIdle(browser,s,targetId,idleUrl){
  if(!idleUrl)throw Error('missing idle URL for owned tab');
  if(sameIdleUrl(await targetUrl(browser,targetId),idleUrl)){await confirmIdle(s,targetId);return;}
  await browser.send('Page.navigate',{url:idleUrl},sidFor(s,targetId));
  for(let i=0;i<60;i++){
    if(sameIdleUrl(await targetUrl(browser,targetId),idleUrl)){await confirmIdle(s,targetId);return;}
    await delay(50);
  }
  throw Error('idle navigation not confirmed; Session retained');
}

// Must be invoked while the workspace's allocation mutex is held.
async function closeSessionOwned(s){
  if(sessions.get(s.session_id)!==s)return {session_id:s.session_id,already_closed:true};
  s.closing=true;
  s.poisoned=true; // Revoke delayed helpers after terminal close.
  let release_error=null;
  try {
    // User's companion thread must leave the managed group before Session
    // release returns this tab to the pool. Old extensions may lack the RPC.
    if (s.workspaceSupported) {
      const activeDesignIds=await extensionCall(null,'workspace.control.design.records');
      if (Array.isArray(activeDesignIds) && activeDesignIds.includes(s.session_id))
        await extensionCall(null,'workspace.control.design.closeSession',{sessionId:s.session_id});
    }
    const returnedTabs=s.leasedTabs.size;
    const closedChildTabs=s.targets.size - returnedTabs;
    await s.mutex.run(async()=>{
      await disposeSessionWorker(s);
      try {
        await s.demoCapture?.dispose();
        s.demoCaptureDisposer?.();
        s.demoEngine?.dispose();
      } finally {
        s.demoCapture=null;s.demoCaptureDisposer=null;s.demoEngine=null;s.demoOutputDir=null;
      }
      const browser=await connectBrowser();
      // Return managed tabs to their original Extension pool; keep their CDP targets.
      for(const tid of [...s.targets]){
        if(s.attachments.has(tid))await removeInitScripts(s,tid);
        if(s.leasedTabs.has(tid)){
          await navigateIdle(browser,s,tid,s.idleUrls.get(tid));
        } else {
          // Unleased child popup targets have no managed pool slot.
          await browser.send('Target.closeTarget',{targetId:tid});
        }
      }
      for(const [,attachment] of s.attachments)await browser.send('Target.detachFromTarget',{sessionId:attachment}).catch(()=>{});
      for(const [tid,disposers] of s.eventDisposers){for(const dispose of disposers)dispose();targets.delete(tid);}
      for(const tid of s.targets)targets.delete(tid);
      s.targets.clear();s.attachments.clear();s.leasedTabs.clear();s.idleUrls.clear();s.eventDisposers.clear();
      await s.localFileServer?.close();
      sessions.delete(s.session_id);
    });
    return {session_id:s.session_id,workspace:s.workspace,target_id:s.rootTargetId,closed_tabs:closedChildTabs,returned_tabs:returnedTabs,returned_to_idle:true,release_error};
  }catch(error){
    s.closing=false; // Keep ownership for a future retry; never reassign on unconfirmed navigation.
    throw error;
  }
}

async function reconcileWorkspaceSessions(workspace){
  for(const s of [...sessions.values()]){
    if(s.workspace!==workspace||s.closing||s.inFlight>0||s.pendingEffects>0)continue;
    // A fresh Session may still be on the WebHelm idle page during a Chrome
    // navigation; the URL is NOT proof its target has been released. Never
    // collect a fresh Session (even when its CDP target looks idle/missing).
    if(!staleSession(s))continue;
    try {await closeSessionOwned(s);}
    catch(error){console.error(JSON.stringify({component:'session-gc',session_id:s.session_id,error:String(error)}));}
  }
}

async function stopSession(sid){
  const s=sessions.get(sid);
  if(!s)throw Error(`unknown session_id: ${sid}`);
  if(s.healing)throw Error('Session is borrowed by HealAgent; retry after recovery');
  s.closing=true;
  // A timeout does not cancel a queued mutex callback. Fence this stop
  // attempt before it can touch a Session whose close request failed.
  const attempt={valid:true,releaseStarted:false};
  const timeoutMs=Math.max(50,Math.min(90000,Number(process.env.WEBHELM_SESSION_STOP_TIMEOUT_MS)||60000));
  const deadline=performance.now()+timeoutMs;
  try {
    await withinDeadline(s.mutex.run(async()=>{}),timeoutMs,'Session stop drain');
    // Browser effects already dispatched by an expired VM may outlive its
    // mutex. They must settle before an idle Tab can be reassigned.
    while(s.pendingEffects>0){
      const remaining=deadline-performance.now();
      if(remaining<=0)throw new SessionDeadlineError('Session stop effects',timeoutMs);
      await withinDeadline(delay(Math.min(25,remaining)),remaining,'Session stop effects');
    }
    return await withinDeadline(leaseMutex(s.workspace).run(async()=>{
      if(!attempt.valid)throw new SessionDeadlineError('Cancelled Session stop',timeoutMs);
      attempt.releaseStarted=true;
      return closeSessionOwned(s);
    }),Math.max(1,deadline-performance.now()),'Session stop release');
  }catch(error){
    attempt.valid=false;
    if(sessions.get(sid)===s && !attempt.releaseStarted){
      s.closing=false;s.poisoned=true;
    }
    // If physical close already started, keep closing=true until its own
    // success/failure path finishes; otherwise GC could race its navigation.
    throw error;
  }
}

function heartbeatSession(sid){
  const s=sessions.get(sid);
  if(!s||s.closing||s.poisoned)throw Error(`unknown session_id: ${sid} (missing, closing or expired)`);
  s.last_used_at=Date.now();
  return {session_id:sid,alive:true,last_used_at:s.last_used_at};
}


return {createSession,startDesignMode,attachDesignMode,stopDesignMode,designStatus,bindDesignTabs,resolveDesignTab,unbindDesignTabs,navigateIdle,reconcileWorkspaceSessions,stopSession,heartbeatSession};
}
