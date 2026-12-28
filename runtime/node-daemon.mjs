#!/usr/bin/env node
import {createOwnershipRpc} from './core/control/ownership-rpc.mjs';
import net from 'node:net';
import {createIpcServer} from './protocol/server.mjs';
import {createBrowserHelpers} from './core/browser/helpers.mjs';
import {appendOperationReceipt} from './core/demo/operation-events.mjs';
import {createSessionDemo} from './core/demo/session-demo.mjs';
import {restartPlan,forcedRestartPlan,writeHandoff,readHandoff,restoreStartupHandoff} from './core/session/handoff.mjs';
import {verifyPreparedChrome} from './core/control/prepared-chrome.mjs';
import {connectInstalledExtension,updateInstalledExtension} from './core/control/extension-release.mjs';
import {acquireMaintenanceLock} from './maintenance-lock.mjs';
import {initializeProfileIdle} from './core/control/profile-startup.mjs';
import {prepareProfileDeletion,closeProfileChrome,finishProfileLifecycle,migrateProfileWorkspace} from './core/control/profile-delete.mjs';
import {workspaceOperation} from './core/control/workspace-operation.mjs';
import {createSessionManager} from './core/session/manager.mjs';
import {createSessionExecution} from './core/session/execution.mjs';
import {createSessionSupervisor} from './core/worker/session-supervisor.mjs';
import {createActionRunner} from './core/session/action-runner.mjs';
import {createExtensionControl} from './core/control/extension-control.mjs';
import {isFileSocket} from './core/ipc/transport.mjs';
import {request,ensureDaemon,ipcTimeoutMs,SOCKET,RUNTIME,LOCK} from './core/ipc/client.mjs';
export {ensureDaemon,ipcTimeoutMs};
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import { resolveAutomaticAction } from './platforms.mjs';
import {localCredits} from './local-credits.mjs';
import {installationStats,startStatsReporting} from './installation-stats.mjs';
import {startOfficialFeedback} from './core/session/official-feedback.mjs';
import {createOfficialActionsUpdater} from './official-auto-update.mjs';
import { diagnosticEvent } from './user-helpers.mjs';
import {createSiteKeepaliveScheduler,heartbeatPageTitle} from './site-keepalive.mjs';
import { PlatformQueueRegistry } from './queue-registry.mjs';
import { idleUrlFromIdentity } from './session-lifecycle.mjs';
import { stopMatchingSessions,stopNamedProfile } from './session-control.mjs';
import { ensureManagedChrome } from './chrome.mjs';
import { createManagedChromeGuard } from './managed-chrome-guard.mjs';
import { PROFILE_DIR, PROFILE_NAME, CLI_WORKSPACE, SHARED_CONFIG_ROOT } from './config-paths.mjs';
import {DEFAULT_PROFILE,namedProfilesRunning,lockSharedMaintenance,assertSharedMaintenanceAllowed} from './profile-selection.mjs';
const PACKAGE_VERSION=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
export { PROFILE_DIR };
const sessions = new Map();
const targets = new Map();
// Pending Session creation is not yet in `sessions`, but its tab must already
// be reserved before the workspace lease mutex is released.
const pendingLeaseTabIds = new Set();
function ownedLeaseTabIds() {
  return [...new Set([...pendingLeaseTabIds,
    ...[...sessions.values()].flatMap(session => [...session.leasedTabs.values()])])];
}
const pending = new Map();
let shutdownDaemon, socket, nextId = 1, browserWs, reconnecting = false, shuttingDown = false;
let queueRegistry, queueRegistryInit, managedChrome;
let profileDeleting=false,startupPrepared=process.env.WEBHELM_MANAGED_PREPARED==='1';
let forceUpgrade=false,residentUpgradeIds=new Set(),upgradePending=startupPrepared, upgradeTimeout=null, activeRequests=0, pendingSessionStarts=0;
let actionsActivating=false,upgradeCommitted=false,startupHandoff=null,idleHost,extensionUpdating=false;
function releaseUpgrade() {
  clearTimeout(upgradeTimeout); upgradeTimeout=null;
  if(!upgradePending||upgradeCommitted)return;
  upgradePending=false;startupPrepared=false;forceUpgrade=false;
  if(queueRegistry && process.env.WEBHELM_QUEUE_PAUSED!=='1')queueRegistry.setPaused(false);
}
async function restartState(force=false){
  const mock=process.env.WEBHELM_CDP_URL&&process.env.WEBHELM_NO_PROFILE_EXTENSION_PROBE==='1'&&sessions.size===0;
  const {workspaces}=mock?{workspaces:[]}:await extensionCall(null,'workspace.list');
  const design=mock?[]:await extensionCall(null,'workspace.control.design.records');
  return (force?forcedRestartPlan:restartPlan)(sessions,workspaces,design);
}
async function prepareUpgrade(force=false) {
  if(!shutdownDaemon)return {ok:true,deferred:true,reason:'daemon_starting'};
  if(upgradePending||actionsActivating||extensionUpdating)return {ok:true,deferred:true,reason:'already_preparing'};
  if(activeRequests!==1||pendingSessionStarts||pendingLeaseTabIds.size||controlPollActive||managedChromeGuard.busy()||(queueRegistry?.activeCount()||0))
    return {ok:true,deferred:true,reason:'daemon_busy',session_count:sessions.size};
  upgradePending=true;forceUpgrade=force;
  try{
    if(queueRegistry)await queueRegistry.stopScheduler();
    const plan=await restartState(force);
    if(!plan.restart_allowed){releaseUpgrade();return {ok:true,deferred:true,reason:'daemon_busy',...plan,records:undefined};}
    upgradeTimeout=setTimeout(releaseUpgrade,60000);upgradeTimeout.unref?.();
    return {ok:true,ready:true,pid:process.pid,version:PACKAGE_VERSION,resident_sessions:plan.records.length};
  }catch(error){releaseUpgrade();return {ok:true,deferred:true,reason:'ownership_uncertain',detail:error.message};}
}
let connectingBrowser=null;
const delay = ms => new Promise(r => setTimeout(r, ms));
class Mutex { constructor(){this.tail=Promise.resolve()} async run(fn){let release;const gate=new Promise(r=>release=r);const prev=this.tail;this.tail=prev.then(()=>gate);await prev;try{return await fn()}finally{release()}} }
class Cdp {
  constructor(url){this.url=url;this.events=new Map();this.closed=false;}
  async connect(){
    if (this.ws && this.ws.readyState===WebSocket.OPEN) return;
    const ws=new WebSocket(this.url); this.ws=ws;
    await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
    this.closed=false;
    ws.addEventListener('message',e=>{let m;try{m=JSON.parse(e.data)}catch{return} if(m.id){const p=pending.get(m.id);if(p){pending.delete(m.id);m.error?p.reject(new Error(m.error.message||'CDP error')):p.resolve(m.result||{})}}else if(m.method){for(const fn of this.events.get(m.method)||[])fn(m.params||{},m.sessionId)}});
    ws.addEventListener('close',()=>{this.closed=true;for(const [id,item] of pending){pending.delete(id);item.reject(Error('CDP WebSocket disconnected'));}});
  }
  on(method,fn){if(!this.events.has(method))this.events.set(method,new Set());this.events.get(method).add(fn);return()=>this.events.get(method)?.delete(fn)}
  async send(method,params={},sessionId){await this.connect();const id=nextId++;return new Promise((resolve,reject)=>{const timeout=method==='Runtime.evaluate'||method==='Page.captureScreenshot'?60000:15000;const timer=setTimeout(()=>{pending.delete(id);reject(new Error(`CDP timeout after ${timeout}ms: ${method}`))},timeout);pending.set(id,{sessionId,resolve:v=>{clearTimeout(timer);resolve(v)},reject:e=>{clearTimeout(timer);reject(e)}});this.ws.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}))})}
}
// Extension workspace acquisition is not atomic across concurrent RPC calls.
// Serialize only the short lease transaction, not browser Session operations.
const leaseMutexes=new Map();
function leaseMutex(workspace) {
  if(!leaseMutexes.has(workspace))leaseMutexes.set(workspace,new Mutex());
  return leaseMutexes.get(workspace);
}
async function acquireIdentityLease(session) {
  return leaseMutex(session.workspace).run(async()=>{
    await reconcileWorkspaceSessions(session.workspace);
    const lease=await extensionCall(session,'workspace.acquireIdentity',{
      name:session.workspace,excludedTabIds:ownedLeaseTabIds(),
    });
    const targetId=await targetForUrl(lease.identityUrl);
    if(!targetId){
      await extensionCall(session,'workspace.release',{name:session.workspace,tabId:lease.tabId}).catch(()=>{});
      throw Error('Workspace extension leased a tab without a matching CDP target');
    }
    if(targets.has(targetId)){
      // Do not navigate/release a tab still owned by another Session.
      throw Error('Workspace extension returned a target already owned by another Session');
    }
    lease.idleUrl ||= idleUrlFromIdentity(lease.identityUrl);
    pendingLeaseTabIds.add(lease.tabId);
    return {lease,targetId};
  });
}
async function connectBrowser(launchReceipt=null) {
  // Never expose a CDP connection before Extension initialization finishes.
  if(connectingBrowser)return connectingBrowser;
  if(browserWs && !browserWs.closed)return browserWs;
  connectingBrowser=(async()=>{
    const chrome=launchReceipt||await ensureManagedChrome({requireExisting:!!startupHandoff||startupPrepared});
    managedChrome=chrome;
    if(startupHandoff&&(chrome.endpoint!==startupHandoff.chrome.endpoint||(startupHandoff.chrome.pid&&chrome.pid!==startupHandoff.chrome.pid)))throw Error('Chrome identity changed during handoff');
    const endpoint=chrome.endpoint;
    let version;
    try{version=await (await fetch(`${endpoint}/json/version`)).json();}
    catch{throw Error(`Managed Chrome CDP unavailable at ${endpoint}`);}
    const browser=new Cdp(version.webSocketDebuggerUrl);
    await browser.connect();
    browserWs=browser;
    debuggerSession=null;
    browser.on('Target.targetCreated',info=>adoptPopup(info.targetInfo));
    browser.on('Target.targetInfoChanged',info=>adoptPopup(info.targetInfo));
    browser.on('Target.targetDestroyed',({targetId})=>{
      if(debuggerSession?.targetId===targetId)debuggerSession=null;
      targets.delete(targetId);
      for(const s of sessions.values())if(s.targets.has(targetId)){
        const ownerSid=s.attachments.get(targetId);
        for(const [id,item] of pending)if(item.sessionId===ownerSid){
          pending.delete(id);
          item.reject(Error(`CDP target closed: ${targetId}. Verify external side effects before retrying.`));
        }
        s.targets.delete(targetId);
        s.attachments.delete(targetId);
        for(const dispose of s.eventDisposers.get(targetId)||[])dispose();
        s.eventDisposers.delete(targetId);
        if(s.targetId===targetId)s.targetId=s.targets.values().next().value;
      }
    });
    await browser.send('Target.setDiscoverTargets',{discover:true});
    try{const installed=await connectInstalledExtension(browser,chrome,{skip:process.env.WEBHELM_NO_PROFILE_EXTENSION_PROBE==='1',allowMissing:PROFILE_NAME!==DEFAULT_PROFILE&&chrome.mode==='managed'&&!startupHandoff&&!startupPrepared&&!sessions.size});
      if(process.env.WEBHELM_NO_PROFILE_EXTENSION_PROBE!=='1')idleHost=await initializeProfileIdle(browser,{...chrome,extensionRestored:['initial-install','restore-missing'].includes(installed.method)},{existing:idleHost,allowRecovery:!startupHandoff&&!startupPrepared&&!sessions.size});
    }
    catch(error){browserWs=null;browser.ws?.close();throw error;}
    if(!reconnecting){
      reconnecting=true;
      try{
        const {targetInfos=[]}=await browser.send('Target.getTargets');
        const available=new Set(targetInfos.filter(t=>t.type==='page').map(t=>t.targetId));
        for(const session of sessions.values())for(const id of [...session.targets]){
          if(available.has(id)){
            try{await attach(session,id,browser);}catch{session.attachments.delete(id);}
          }else {session.targets.delete(id);session.attachments.delete(id);}
        }
      }finally{reconnecting=false;}
    }
    return browser;
  })();
  try{return await connectingBrowser;}
  finally{connectingBrowser=null;}
}

// The daemon owns both the managed Chrome process and the default WebHelm
// group. Chrome auto-updates can terminate the browser while the Node daemon
// survives; an RPC-only health check cannot recover that loss.
const defaultWorkspaceMutex=new Mutex();
async function defaultWorkspaceName() {
  if (process.env.WEBHELM_NO_PROFILE_EXTENSION_PROBE === '1') return CLI_WORKSPACE;
  return defaultWorkspaceMutex.run(async()=>{
    const activeLegacySessions=[...sessions.values()].filter(s=>s.workspace===(PROFILE_NAME===DEFAULT_PROFILE?'Harness':'WebHelm')).length;
    const result=await migrateProfileWorkspace(extensionCall,{activeLegacySessions,profile:PROFILE_NAME});
    return result.name;
  });
}
async function guardManagedChrome(){
  if(startupPrepared)return verifyPreparedChrome({connectBrowser,extensionCall,chrome:()=>managedChrome});
  if(shuttingDown || upgradePending || extensionUpdating || process.env.WEBHELM_CDP_URL || process.env.WEBHELM_NO_PROFILE_EXTENSION_PROBE==='1')
    return {skipped:true};
  if(connectingBrowser)await connectingBrowser;
  const actual=await ensureManagedChrome();
  if(!browserWs || browserWs.closed || managedChrome?.pid!==actual.pid || managedChrome?.endpoint!==actual.endpoint){
    const old=browserWs;
    browserWs=null;debuggerSession=null;
    if(old && !old.closed)old.ws?.close();
    await connectBrowser(actual);
  }
  managedChrome=actual;
  // Session leasing also creates missing workspaces. Serialize this short
  // identity transaction with session start so one group is created, not two.
  const name=await defaultWorkspaceName();
  const state=await leaseMutex(name).run(async()=>{
    let current;
    try {current=await extensionCall(null,'workspace.status',{name});}
    catch(error){
      if(sessions.size)throw error; // Never hot reload an Extension used by active Sessions.
      const browser=await connectBrowser();
      await connectInstalledExtension(browser,managedChrome);
      current=await extensionCall(null,'workspace.status',{name});
    }
    if(!current?.initialized || !Number.isInteger(current.physicalTabs) || current.physicalTabs<1)
      current=await extensionCall(null,'workspace.ensure',{name});
    return current;
  });
  return {managed_chrome_pid:actual.pid,group_id:state.groupId,physical_tabs:state.physicalTabs};
}
const managedChromeGuard=createManagedChromeGuard(guardManagedChrome,{
  intervalMs:Number(process.env.WEBHELM_CHROME_GUARD_INTERVAL_MS||15000),
  onError:error=>console.warn(`WebHelm managed Chrome health check: ${error.message}`),
});
function adoptPopup(info){if(info?.type!=='page'||!info.openerId)return;const owner=targets.get(info.openerId);if(owner){owner.targets.add(info.targetId);targets.set(info.targetId,owner)}}
async function attach(s,targetId,b=null){b ||= await connectBrowser();const {sessionId}=await b.send('Target.attachToTarget',{targetId,flatten:true});s.targets.add(targetId);s.attachments.set(targetId,sessionId);targets.set(targetId,s);for(const d of ['Page','DOM','Runtime','Network'])await b.send(`${d}.enable`,{},sessionId);for(const dispose of s.eventDisposers?.get(targetId)||[])dispose();const removers=[];for(const method of ['Page.loadEventFired','Page.domContentEventFired','Page.javascriptDialogOpening','Page.javascriptDialogClosed','Runtime.exceptionThrown','Network.requestWillBeSent','Network.responseReceived','Network.loadingFailed','Network.loadingFinished'])removers.push(b.on(method,(params,owner)=>{if(owner===sessionId){if(s.events.length>=500)s.events.shift();const safe=diagnosticEvent(method,params);if(safe)s.events.push({method,params:safe,target_id:targetId})}}));s.eventDisposers?.set(targetId,removers);return sessionId}
function sidFor(s,targetId=s.targetId){const sid=s.attachments.get(targetId);if(!sid)throw new Error(`target ${targetId} is not attached to this session`);return sid}
async function evaluate(s,expression,targetId=s.targetId,awaitPromise=true){if(s.poisoned || s.closing)throw Error('Session execution expired or closing');if(!s.targets.has(targetId)||(s.healing&&targetId!==s.targetId))throw Error('cannot evaluate a target outside the active WebHelm session');const b=await connectBrowser();if(s.poisoned || s.closing)throw Error('Session execution expired or closing');const r=await b.send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise,userGesture:true},sidFor(s,targetId));if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result?.value}
async function cdp(s,method,params={},targetId=s.targetId){if(s.poisoned || s.closing)throw Error('Session execution expired or closing');if(s.healing&&(targetId!==s.targetId||['Target.closeTarget','Target.activateTarget','Browser.close','Page.close','Target.createTarget'].includes(method)))throw Error('HealAgent cannot change Tab ownership');if(method==='Target.createTarget')throw Error('Target.createTarget is disabled; use new_tab(url)');if(method==='Target.attachToTarget'||method==='Target.detachFromTarget')throw Error('direct target attachment changes are disabled in WebHelm sessions');if(['Target.closeTarget','Target.activateTarget'].includes(method)&&!s.targets.has(params.targetId))throw Error('cannot operate on a tab outside the active WebHelm session');return connectBrowser().then(async browser=>{ if(s.poisoned || s.closing)throw Error('Session execution expired or closing'); const first_ms=Date.now(); const reply=method.startsWith('Target.')||method.startsWith('Browser.')||method.startsWith('ServiceWorker.') ? await browser.send(method,params) : await browser.send(method,params,sidFor(s,targetId)); const last_ms=Date.now(); const kind=method==='Input.insertText'?'type' : method==='Input.dispatchMouseEvent'&&params.type==='mousePressed'?'click' : method==='Input.dispatchKeyEvent'&&params.type==='keyDown'?'key':null; if(kind)appendOperationReceipt(s,{kind,first_ms,last_ms,source:'cdp_dispatch_ack',target_id:targetId}); return reply; })}
const EXTENSION_ID='kkkpgmhpoeceojalkpfdidffdfnlgdog';
const EXTENSION_PREFIX=`chrome-extension://${EXTENSION_ID}/`;
let debuggerSession=null;
function extensionConfigured(){
  if(process.env.WEBHELM_NO_PROFILE_EXTENSION_PROBE==='1')return false;
  // A sleeping MV3 worker has no CDP target. Chrome records the installed
  // extension in Secure Preferences even when no extension page is open.
  for(const filename of ['Default/Secure Preferences','Default/Preferences']){
    try{
      const config=JSON.parse(fs.readFileSync(path.join(PROFILE_DIR,filename),'utf8'));
      const extension=config.extensions?.settings?.[EXTENSION_ID];
      if(extension)return extension.state!==0;
    }catch{}
  }
  return false;
}
async function evaluateExtension(browser,sessionId,expression){
  const result=await browser.send('Runtime.evaluate',{
    expression,returnByValue:true,awaitPromise:true},sessionId);
  if(result.exceptionDetails)throw Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text||'extension evaluation failed');
  const value=result.result?.value;
  if(!value?.ok)throw Error(value?.error?.message||'workspace extension RPC failed');
  return value.result;
}
// Extension service-worker RPC uses one debugger attachment and must not
// race concurrent capacity polls, migration and browser Session allocation.
const extensionRpcMutex=new Mutex();
const extensionCall=createOwnershipRpc({mutex:extensionRpcMutex,call:extensionCallSerialized,visibleSessions,ownedLeaseTabIds,queue:()=>queueRegistry?.list().items||[]});
async function extensionCallSerialized(_session,method,args={}) {
  const browser=await connectBrowser();
  const request=JSON.stringify({method,args});
  const {targetInfos=[]}=await browser.send('Target.getTargets');
  const worker=targetInfos.find(t=>t.type==='service_worker'&&t.url.startsWith(EXTENSION_PREFIX));
  if(worker){
    if(debuggerSession?.targetId!==worker.targetId){
      debuggerSession=null;
      const {sessionId}=await browser.send('Target.attachToTarget',{targetId:worker.targetId,flatten:true});
      debuggerSession={targetId:worker.targetId,sessionId};
    }
    try{return await evaluateExtension(browser,debuggerSession.sessionId,
      `globalThis.browserWorkspaceManagerRpc(${request})`);
    }catch(error){debuggerSession=null;throw error;}
  }
  // Pages (including an agent-opened extension page) cannot mutate groups.
  // Wake the MV3 worker using a read-only message, then invoke the actual
  // operation directly in the worker over daemon-owned CDP.
  const page=targetInfos.find(t=>t.type==='page'&&t.url.startsWith(EXTENSION_PREFIX)&&
    (t.url.includes('/workspace.html')||t.url.includes('/helm.html')));
  if(!page&&(upgradePending||startupHandoff))throw Error('Extension worker unavailable during fenced upgrade; refusing to open tabs');
  if(!page && !extensionConfigured())
    throw Error('WebHelm workspace extension is not installed or enabled');
  const wakeTarget=page?.targetId||(await browser.send('Target.createTarget',{
    url:`${EXTENSION_PREFIX}helm.html?webhelm_wakeup=1`,background:true})).targetId;
  const temporary=!page;
  let wakeSession;
  try {
    ({sessionId:wakeSession}=await browser.send('Target.attachToTarget',{targetId:wakeTarget,flatten:true}));
    let awake=false;
    for(let attempt=0;attempt<20;attempt++){
      try{
        await evaluateExtension(browser,wakeSession,
          'chrome.runtime.sendMessage({method:"workspace.list"})');
        awake=true;break;
      }catch(error){
        if(attempt===19)throw error;
        await delay(100);
      }
    }
    if(!awake)throw Error('WebHelm Extension did not awaken');
  } finally {
    if(wakeSession)await browser.send('Target.detachFromTarget',{sessionId:wakeSession}).catch(()=>{});
    if(temporary)await browser.send('Target.closeTarget',{targetId:wakeTarget}).catch(()=>{});
  }
  for(let attempt=0;attempt<30;attempt++){
    const {targetInfos:updated=[]}=await browser.send('Target.getTargets');
    const active=updated.find(t=>t.type==='service_worker'&&t.url.startsWith(EXTENSION_PREFIX));
    if(active){
      const {sessionId}=await browser.send('Target.attachToTarget',{targetId:active.targetId,flatten:true});
      debuggerSession={targetId:active.targetId,sessionId};
      try{return await evaluateExtension(browser,sessionId,
        `globalThis.browserWorkspaceManagerRpc(${request})`);}
      catch(error){debuggerSession=null;throw error;}
    }
    await delay(100);
  }
  throw Error('WebHelm Extension Service Worker did not become available after wake');
}
async function targetForUrl(url){for(let i=0;i<100;i++){const {targetInfos=[]}=await connectBrowser().then(b=>b.send('Target.getTargets'));const match=targetInfos.find(t=>t.type==='page'&&t.url===url);if(match)return match.targetId;await delay(50)}return null}
async function extensionSupported() {
  const browser=await connectBrowser();
  const {targetInfos=[]}=await browser.send('Target.getTargets');
  const installed=targetInfos.some(t=>t.url?.startsWith(EXTENSION_PREFIX))||extensionConfigured();
  if(!installed)return false;
  let error;
  for(let attempt=0;attempt<3;attempt++){
    try{await extensionCall({workspace:CLI_WORKSPACE},'workspace.list');return true;}
    catch(e){error=e;if(attempt<2)await delay(150);}
  }
  throw Error(`WebHelm extension installed but RPC unavailable: ${error?.message||'unknown'}`);
}

// Applications (Relay, Neo, etc.) provision Workspaces through the daemon IPC,
// never through the agent-facing CLI or its session JavaScript namespace.
async function getQueueRegistry() {
  if(queueRegistry) return queueRegistry;
  if(!queueRegistryInit){
    const instance=new PlatformQueueRegistry({
      persistenceRoot:RUNTIME,
      startSession:({url,workspace})=>createSession({url,workspace}),
      stopSession,
      runAction:req=>runPlatform(req,true),
      paused:upgradePending||process.env.WEBHELM_QUEUE_PAUSED==='1',
      logger:entry=>console.error(JSON.stringify({component:'queue-registry',...entry})),
    });
    queueRegistryInit=instance.start().then(()=>{queueRegistry=instance;return instance;}).catch(error=>{
      queueRegistryInit=null;throw error;
    });
  }
  return queueRegistryInit;
}
async function workspaceCapacity(req={}) {
  const name=typeof req.workspace==='string'&&req.workspace.trim()?req.workspace.trim():await defaultWorkspaceName();
  const observedAt=new Date().toISOString();
  try {
    const state=await extensionCall(null,'workspace.status',{name});
    const idle=Array.isArray(state.idleTabIds)?state.idleTabIds.length:
      Number.isInteger(state.idle)?state.idle:null;
    const leased=Array.isArray(state.leasedTabIds)?state.leasedTabIds.length:
      Number.isInteger(state.leased)?state.leased:null;
    const poolSize=Number.isInteger(state.poolSize)?state.poolSize:null;
    const maximum=Number.isInteger(state.maxCapacity)?state.maxCapacity:poolSize;
    const available=maximum!==null&&leased!==null?Math.max(0,maximum-leased):null;
    return {name,poolSize,idle,leased,available,observedAt,reason:null};
  } catch(error) {
    return {name,poolSize:null,idle:null,leased:null,available:null,
      observedAt,reason:`WebHelm capacity unavailable: ${error.message}`};
  }
}

// The daemon alone consumes Extension control requests via CDP.
let controlPollActive = false;
let adViewAck=[];
function visibleSessions() {
  return [...sessions.values()].map(s => ({
    session_id:s.session_id,workspace:s.workspace,last_used_at:s.last_used_at,
    tabId:s.leasedTabs.get(s.targetId) ?? s.leasedTabs.get(s.rootTargetId) ?? null,
    tabIds:[...s.leasedTabs.values()],
  }));
}
function stopWorkspaceSessions(workspace) {
  return stopMatchingSessions(sessions, session => session.workspace === workspace, stopSession);
}
function stopAllSessions() {
  return stopMatchingSessions(sessions, () => true, stopSession);
}
const state = {
  get controlPollActive() { return controlPollActive; }, set controlPollActive(value) { controlPollActive=value; },
  get shuttingDown() { return shuttingDown; }, set shuttingDown(value) { shuttingDown=value; },
  get actionsActivating() { return actionsActivating; }, set actionsActivating(value) { actionsActivating=value; },
  get extensionUpdating() { return extensionUpdating; },
  get upgradePending() { return upgradePending; }, set upgradePending(value) { upgradePending=value; },
  get pendingSessionStarts() { return pendingSessionStarts; }, set pendingSessionStarts(value) { pendingSessionStarts=value; },
  get queueRegistry() { return queueRegistry; }, set queueRegistry(value) { queueRegistry=value; },
  get adViewAck() { return adViewAck; }, set adViewAck(value) { adViewAck=value; }
};
const {makeExtendedHelpers,removeInitScripts}=createBrowserHelpers({
  evaluate,cdp,connectBrowser,acquireIdentityLease,extensionCall,pendingLeaseTabIds,attach,sidFor,
  navigateIdle:(...args)=>navigateIdle(...args),targets,delay,leaseMutex,
  visibleSessions,getQueueRegistry,
});
const {demoRequest}=createSessionDemo({sessions,evaluate,connectBrowser,sidFor});
const workerSupervisor=createSessionSupervisor();
const {createSession,navigateIdle,reconcileWorkspaceSessions,stopSession,heartbeatSession}=createSessionManager({
  state,sessions,targets,pendingLeaseTabIds,connectBrowser,defaultWorkspaceName,Mutex,extensionSupported,
  acquireIdentityLease,attach,sidFor,makeExtendedHelpers,extensionCall,visibleSessions,removeInitScripts,leaseMutex,delay,disposeSessionWorker:workerSupervisor.dispose,
});
const {execute}=createSessionExecution({sessions,workerSupervisor});
const {actionOutput,runPlatform}=createActionRunner({sessions,createSession,stopSession,makeExtendedHelpers,workerSupervisor});
export {actionOutput};
const {pollExtensionControl}=createExtensionControl({
  state,sessions,pendingLeaseTabIds,extensionCall,heartbeatSession,stopSession,createSession,visibleSessions,getQueueRegistry,
  stopAllSessions,stopWorkspaceSessions,syncInstallationStats,
  prepareDelete:renameTo=>prepareProfileDeletion({name:PROFILE_NAME,renameTo,busy:()=>!shutdownDaemon||shuttingDown||activeRequests||sessions.size||pendingSessionStarts||pendingLeaseTabIds.size||managedChromeGuard.busy()||actionsActivating||extensionUpdating||queueRegistry?.activeCount()||queueRegistry?.list().items.length,
    pause:()=>{profileDeleting=true;upgradePending=true},release:()=>{profileDeleting=false;releaseUpgrade()},queue:queueRegistry,restartState,chrome:async()=>{await connectBrowser();return managedChrome},closeChrome:receipt=>closeProfileChrome(receipt,managedChrome,browserWs),shutdown:options=>shutdownDaemon(options)}),
});
const siteKeepalive = createSiteKeepaliveScheduler({
  listSites:() => extensionCall(null,'workspace.control.site.list'),
  report:result => extensionCall(null,'workspace.control.site.report',result),
  canRun:async() => {
    if (shuttingDown || upgradePending || actionsActivating || extensionUpdating) return false; // Low priority: use idle browser capacity only.
    const capacity=await workspaceCapacity();
    return Number.isInteger(capacity.available) && capacity.available > 0;
  },
  recover:async sid => {
    const session=sessions.get(sid);
    if (!session) return true;
    if (session.closing) return false;
    await stopSession(sid);
    return !sessions.has(sid);
  },
  run:async plan => {
    if(resolveAutomaticAction(plan.platform,plan.action).credits>0)throw Error('Paid Action cannot be used as an automatic heartbeat');
    let title='';
    const outcome=await runPlatform({platform:plan.platform,action:plan.action,
      url:plan.url,auto_session:true,config:{}},true,async(helpers,value)=>{
        if(value?.status==='alive') title=heartbeatPageTitle(await helpers.page_info(),plan.site.id);
      },true);
    if (outcome.result.cleanup?.release_error) return {status:'release_error',releaseSessionId:outcome.result.cleanup.session_id};
    if (!outcome.result.ok) throw Error('Platform heartbeat action failed');
    return {...outcome.result.value,title};
  },
});
export async function handle(req){if(profileDeleting&&req.op!=='ping')throw Error('Profile deletion in progress');
  if(sessions.get(req.session_id)?.healing&&!['exec','heartbeat'].includes(req.op))throw Error('Session is borrowed by HealAgent');
  if(extensionUpdating&&['start','start-local-file','workspace-create','workspace-configure','workspace-resize','workspace-delete'].includes(req.op))throw Error('Extension update in progress; retry request');
  if(actionsActivating && !['ping','list','queue-list'].includes(req.op))throw Error('Official Actions are updating; retry request');
  if(upgradePending && !['ping','upgrade-release','upgrade-commit'].includes(req.op))
    throw Error('WebHelm Runtime upgrade in progress; retry request');
  switch(req.op){
  case'extension-upgrade':{
    if(extensionUpdating||upgradePending||actionsActivating||pendingSessionStarts||pendingLeaseTabIds.size||controlPollActive||managedChromeGuard.busy())throw Error('Another maintenance operation is running');
    const unlock=acquireMaintenanceLock(RUNTIME);if(!unlock)throw Error('Another Runtime maintenance operation is running');
    extensionUpdating=true;
    try{await connectBrowser();return await updateInstalledExtension(managedChrome.endpoint);}
    finally{extensionUpdating=false;unlock();}
  }
  case'profile-stop':return stopNamedProfile({name:PROFILE_NAME,busy:()=>!shutdownDaemon||activeRequests!==1||sessions.size||pendingSessionStarts||pendingLeaseTabIds.size||controlPollActive||managedChromeGuard.busy()||queueRegistry?.activeCount()||queueRegistry?.list().items.length,pause:()=>{upgradePending=true;},release:releaseUpgrade,queue:queueRegistry,restartState,shutdown:()=>shutdownDaemon?.()});
  case'restart-state':{const {records,...result}=await restartState();return result;}
  case'upgrade-prepare':return prepareUpgrade(req.force===true);
  case'upgrade-release':releaseUpgrade();return {ok:true,released:true};
  case'upgrade-commit':{
    if(!upgradePending||upgradeCommitted)throw Error('Runtime upgrade has not been prepared');
    const plan=await restartState(forceUpgrade);
    if(!upgradePending||!plan.restart_allowed)throw Error('Runtime handoff no longer safe');
    writeHandoff(RUNTIME,plan.records,managedChrome);residentUpgradeIds=new Set(plan.records.map(r=>r.session_id));upgradeCommitted=true;
    clearTimeout(upgradeTimeout);upgradeTimeout=null;
    setTimeout(()=>shutdownDaemon?.(),150).unref();
    return {ok:true,stopping:true,pid:process.pid};
  }
  case'ping':return {ok:true,profile:PROFILE_NAME,pid:process.pid,upgrade_pending:upgradePending,force_handoff:true,implementation:'node',release_root:fileURLToPath(new URL('../',import.meta.url)).replace(/[\\/]$/,''),version:PACKAGE_VERSION,queue_paused:upgradePending||process.env.WEBHELM_QUEUE_PAUSED==='1',session_count:sessions.size,managed_chrome:managedChrome||{profile_dir:PROFILE_DIR, endpoint:process.env.WEBHELM_CDP_URL||'http://127.0.0.1:9222',reused:true},chrome_guard:managedChromeGuard.status()};case'guard-check':{let status=await managedChromeGuard.tick();for(let retry=0;retry<6 && status.status!=='healthy' && !status.skipped;retry++){await delay(800);status=await managedChromeGuard.tick();}if(status.status!=='healthy' && !status.skipped)throw Error(`WebHelm Chrome health degraded: ${status.error||status.status}`);return {ok:true,chrome_guard:status};}case'heartbeat':return heartbeatSession(req.session_id);case'list':return {session_count:sessions.size,sessions:[...sessions.values()].map(s=>({session_id:s.session_id,workspace:s.workspace,target_id:s.targetId,last_used_at:s.last_used_at}))};case'start-local-file':if(typeof req.file!=='string')throw Error('--file required');return createSession(req);case'start':return createSession(req);case'exec':return execute(req);case'stop':return stopSession(req.session_id);case'stop-all':return stopAllSessions();case'stop-workspace':{if(typeof req.workspace!=='string'||!req.workspace.trim())throw Error('workspace required');return stopWorkspaceSessions(req.workspace)}case'capacity':return workspaceCapacity(req);case'workspace-create':case'workspace-configure':case'workspace-resize':case'workspace-delete':return workspaceOperation(req,extensionCall);case'queue-enqueue':return (await getQueueRegistry()).enqueue(req);case'queue-list':return (await getQueueRegistry()).list();case'queue-receipt':return (await getQueueRegistry()).receipt(req.queue_id);case'queue-cancel':return (await getQueueRegistry()).cancel(req.queue_id);case'demo-user-tab':return extensionCall(null,'workspace.control.demo.userTab',{action:req.action,url:req.url,tabId:req.tabId});case'demo':return demoRequest(req);case'stats-status':return {...installationStats().status(),localUsage:installationStats().localUsage()};case'credits-status':return localCredits().status();case'credits-topup':return localCredits().topup(req.cents);case'credits-refresh':return localCredits().refresh();case'credits-import':return localCredits().importReceipt(req.receipt);case'platform-run':return runPlatform(req);default:throw Error(`unknown op: ${req.op}`)}}
export const serve=createIpcServer({handle,onStart:()=>{activeRequests++},onFinish:()=>{activeRequests--}});
let statsReporter;
function syncInstallationStats(){if(!shuttingDown)void statsReporter?.kick();}

async function main(){fs.mkdirSync(RUNTIME,{recursive:true,mode:0o700});let lockfd;try{lockfd=fs.openSync(LOCK,'wx',0o600);fs.writeFileSync(lockfd,String(process.pid))}catch{throw Error(`Node pilot lock exists: ${LOCK}`)}if(isFileSocket()&&fs.existsSync(SOCKET)){try{const c=net.createConnection(SOCKET);await new Promise((res,rej)=>{c.once('connect',res);c.once('error',rej)});c.destroy();fs.closeSync(lockfd);fs.unlinkSync(LOCK);throw Error(`Node daemon socket already active: ${SOCKET}`)}catch(e){if(e.message.includes('already active'))throw e;fs.unlinkSync(SOCKET)}}startupHandoff=readHandoff(RUNTIME);
  if(startupHandoff){await restoreStartupHandoff({receipt:startupHandoff,sessions,connectBrowser,extensionCall,attach,makeExtendedHelpers,Mutex,visibleSessions,runtime:RUNTIME});startupHandoff=null;}
  socket=net.createServer(serve);await new Promise((res,rej)=>socket.listen({path:SOCKET,readableAll:false,writableAll:false},res).once('error',rej));if(isFileSocket())fs.chmodSync(SOCKET,0o600);connectBrowser().catch(()=>{});managedChromeGuard.start();await getQueueRegistry();
  let releaseShared=null;
  const officialUpdater=createOfficialActionsUpdater({
    canActivate:()=>PROFILE_NAME===DEFAULT_PROFILE&&!namedProfilesRunning().length&&!shuttingDown&&!upgradePending&&!actionsActivating&&!activeRequests&&!sessions.size&&!pendingSessionStarts&&!pendingLeaseTabIds.size&&!controlPollActive&&!(queueRegistry?.activeCount()||0),
    beginActivation:()=>{const release=lockSharedMaintenance();try{assertSharedMaintenanceAllowed();releaseShared=release;}catch(e){release();throw e;}actionsActivating=true;queueRegistry?.setPaused(true)},
    endActivation:async()=>{try{await queueRegistry?.refresh()}finally{releaseShared?.();releaseShared=null;actionsActivating=false;if(!shuttingDown&&!upgradePending&&process.env.WEBHELM_QUEUE_PAUSED!=='1')queueRegistry?.setPaused(false)}},
    log:event=>console.log(JSON.stringify({component:'official-actions-update',...event})),
  });
  // Check on startup and every minute; successful checks are throttled.
  statsReporter=PROFILE_NAME===DEFAULT_PROFILE?startStatsReporting():{kick:async()=>{},stop:async()=>{}};
  const feedbackReporter=PROFILE_NAME===DEFAULT_PROFILE?startOfficialFeedback(SHARED_CONFIG_ROOT):{stop:async()=>{}};
  const actionsTimer=setInterval(()=>officialUpdater.tick().catch(()=>{}),60000);
  officialUpdater.tick().catch(()=>{});
  const controlTimer=setInterval(()=>pollExtensionControl(),3000);
  const siteTimer=setInterval(()=>siteKeepalive.tick().catch(e=>console.warn(`WebHelm site keep-alive: ${e.message}`)),Math.max(1000,Number(process.env.WEBHELM_SITE_HEARTBEAT_POLL_MS)||30000));
  pollExtensionControl().catch(()=>{});
  siteKeepalive.tick().catch(()=>{});
  const cleanup=shutdownDaemon=async({deleteLayout,renameLayout,unlock}={})=>{if(shuttingDown)return;shuttingDown=true;clearInterval(controlTimer);clearInterval(siteTimer);clearInterval(actionsTimer);await statsReporter.stop();await feedbackReporter.stop();managedChromeGuard.stop();if(queueRegistry)await queueRegistry.shutdown().catch(()=>{});if(!upgradeCommitted)await stopAllSessions().catch(()=>{});else if(forceUpgrade)await stopMatchingSessions(sessions,s=>!residentUpgradeIds.has(s.session_id),stopSession).catch(()=>{});await workerSupervisor.disposeAll();idleHost?.close();socket?.close();try{if(isFileSocket()&&fs.existsSync(SOCKET))fs.unlinkSync(SOCKET)}catch{}try{fs.closeSync(lockfd);fs.unlinkSync(LOCK)}catch{}try{finishProfileLifecycle({deleteLayout,renameLayout,unlock})}catch(e){console.error('Profile lifecycle failed: '+e.message);process.exit(1)}process.exit(0)};process.on('SIGTERM',cleanup);process.on('SIGINT',cleanup);process.once('exit',()=>workerSupervisor.killAll())}
if(process.argv[2]==='daemon')main().catch(e=>{console.error(e);process.exit(1)});
export {request,SOCKET,RUNTIME};
