import { WorkspaceManager } from "./workspace-manager.mjs";
import { ControlChannel } from "./control-channel.mjs";
import { summarizeWorkspaces } from "./workspace-summary.mjs";
import { sessionBadge } from "./session-badge.mjs";
import { createControlRpc } from "./control-rpc.mjs";
import { DesignMode } from "./design-mode.mjs";
import {createActivityFootprint,isManagedActivityTab} from "./activity-footprint.mjs";
import { sitesWithStatus, siteIsOffline, rememberKeptSiteTitles } from "./site-registry.mjs";
import {authorizeIdleSender,remoteIdleResource} from "./idle-external.mjs";

const manager = new WorkspaceManager(chrome);
const idleReady = manager.loadPersistentIdleOrigin();
const control = new ControlChannel(chrome);
const design = new DesignMode(chrome, manager, control);
const activity = createActivityFootprint(chrome,()=>Date.now(),async tab=>{
  if(await isManagedActivityTab(tab,manager,chrome))return true;
  // Also exclude a leased tab whose group was unexpectedly removed.
  const state=await control.status();
  return state.sessions?.some(s=>s.tabId===tab.id||s.tabIds?.includes(tab.id))===true;
});
manager.setOwnershipProvider(async () => {
  const state = await control.status();
  return state.connected ? state.sessions : null;
});
// The daemon owns the installation identity and consent. No independent
// network statistics sender exists in the extension.
const AD_EVENTS="ad.views.pending.v1";
const LOCAL_USAGE="webhelm.local-usage.v1";
let adIdentity=null,adIdentityAt=0,adSerial=Promise.resolve();
const adUuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function adTransaction(fn){const next=adSerial.catch(()=>{}).then(fn);adSerial=next;return next}
async function adEvents(){const d=await chrome.storage.local.get(AD_EVENTS);return Array.isArray(d[AD_EVENTS])?d[AD_EVENTS].filter(e=>e.createdAt>Date.now()-172800000):[]}
function configureAdStats(args){
 return adTransaction(async()=>{
  if(Object.hasOwn(args,"localUsage")){
   const v=args.localUsage;
   const localUsage=v&&Number.isSafeInteger(v.todayCalls)&&v.todayCalls>=0&&Number.isSafeInteger(v.totalCalls)&&v.totalCalls>=v.todayCalls?{todayCalls:v.todayCalls,totalCalls:v.totalCalls}:null;
   await chrome.storage.session.set({[LOCAL_USAGE]:{value:localUsage,at:Date.now()}});
  }
  adIdentity=typeof args.installationId==="string"&&adUuid.test(args.installationId)?args.installationId:null;adIdentityAt=Date.now();
  if(!adIdentity){await chrome.storage.local.remove(AD_EVENTS);return []}
  const ack=new Set(args.ack||[]),events=(await adEvents()).filter(e=>!ack.has(e.eventId));
  await chrome.storage.local.set({[AD_EVENTS]:events});return events.slice(0,500).map(({token,eventId})=>({token,eventId}));
 });
}
const closingWindowIds = new Set();
let badgeTimer = null;
let lastIconState = null;

async function refreshBadge() {
  const {connected, sessionCount} = await control.status();
  const offlineSites = (await sitesWithStatus(chrome)).filter(siteIsOffline).length;
  const badge = sessionBadge({connected, sessionCount, offlineSites});
  if (lastIconState !== badge.iconState) {
    try {
      await chrome.action.setIcon({path:{16:`icons/webhelm-${badge.iconState}-16.png`,32:`icons/webhelm-${badge.iconState}-32.png`}});
      lastIconState=badge.iconState;
    } catch(error) { console.warn("WebHelm icon update failed",error); }
  }
  await chrome.action.setBadgeText({text: badge.text});
  await chrome.action.setBadgeBackgroundColor({color: badge.color});
  await chrome.action.setTitle({title: badge.title});
}

function scheduleBadge() {
  if (badgeTimer !== null) clearTimeout(badgeTimer);
  badgeTimer = setTimeout(() => {
    badgeTimer = null;
    refreshBadge().catch(error => console.warn("WebHelm badge update failed", error));
  }, 100);
}

const BADGE_ALARM = "webhelm.badge-refresh";
const ORPHAN_ALARM = "webhelm.orphan-lease-recovery";
async function scheduleBadgeAlarm() {
  await chrome.alarms.create(BADGE_ALARM, {periodInMinutes: 0.5});
  await chrome.alarms.create(ORPHAN_ALARM, {periodInMinutes: 1});
}
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === BADGE_ALARM) scheduleBadge();
  if (alarm.name === ORPHAN_ALARM) design.reconcile().catch(error => console.warn("Design Mode recovery:",error));
  if (alarm.name === ORPHAN_ALARM) manager.recoverConfiguredOrphans().catch(error => {
    console.warn("WebHelm orphan lease recovery failed", error);
  });
});
scheduleBadgeAlarm().catch(error => console.warn("WebHelm badge alarm failed", error));

async function removeLegacyContextMenu() {
  // Legacy release-all operated on extension tabs but did not stop Node Sessions.
  try { await chrome.contextMenus.remove("browser-workspace.release-all"); }
  catch { /* already absent */ }
}

idleReady.then(() => design.reconcile()).then(() => manager.restoreConfiguredWorkspaces())
  .then(scheduleBadge)
  .catch(error => console.warn("WebHelm failed to restore configured workspaces", error));
removeLegacyContextMenu().catch(() => {});
chrome.runtime.onInstalled.addListener(() => {
  removeLegacyContextMenu().catch(() => {});
  scheduleBadge();
});
chrome.runtime.onStartup.addListener(() => {
  removeLegacyContextMenu().catch(() => {});
  scheduleBadge();
});

const controlRpc = createControlRpc({control, manager, design, activity, summarizeWorkspaces, scheduleBadge});

globalThis.browserWorkspaceManagerRpc = async (request) => {
  try {
    await idleReady;
    await design.ready;
    const method = String(request?.method || "");
    if(method==="ads.collect")return {ok:true,result:await configureAdStats(request.args||{})};
    const result = method.startsWith("workspace.control.")
      ? await controlRpc(method, request.args || {})
      : await manager.rpc(request);
    if (["workspace.acquireIdentity", "workspace.acquire", "workspace.release",
         "workspace.releaseAll", "workspace.resize", "workspace.ensure",
         "workspace.delete", "workspace.create"].includes(method)) scheduleBadge();
    return {ok: true, result};
  } catch (error) {
    return {
      ok: false,
      error: {
        message: error?.message || String(error),
        name: error?.name || "Error",
      },
    };
  }
};

// Only the daemon's direct Service Worker RPC may provision, resize, delete,
// or restore Workspace identities. A browser Session on an extension page must
// not gain management rights through chrome.runtime.sendMessage().
const APPLICATION_ONLY_METHODS = new Set([
  "workspace.create", "workspace.resize", "workspace.configure", "workspace.delete",
  "workspace.ensure", "workspace.migrateDefault", "workspace.idle.status", "workspace.idle.configure",
  "workspace.acquire", "workspace.acquireIdentity",
  "workspace.release", "workspace.releaseAll",
  "workspace.control.design.enter", "workspace.control.design.status", "workspace.control.design.quickAttach",
  "workspace.control.demo.userTab",
]);
async function idleUsageRequest(sender){
 const state=await control.status();
 if(!state.connected||state.sessions?.some(s=>s.tabId===sender.tab?.id||s.tabIds?.includes(sender.tab?.id)))return null;
 const saved=(await chrome.storage.session.get(LOCAL_USAGE))[LOCAL_USAGE];
 return Number.isFinite(saved?.at)&&Date.now()-saved.at<=90000?saved.value:null;
}
async function idleAdRequest(request,sender){
 return adTransaction(async()=>{
  const state=await control.status();
  if(!state.connected||state.sessions?.some(s=>s.tabId===sender.tab?.id||s.tabIds?.includes(sender.tab?.id))||!adIdentity||Date.now()-adIdentityAt>15000)return {installationId:null};
  if(request.method==="ads.identity")return {installationId:adIdentity};
  const {token,eventId}=request.args||{};
  if(!adUuid.test(token)||!adUuid.test(eventId))throw Error("Invalid advertisement event");
  const events=await adEvents();
  if(events.length>=2000)return {recorded:false};
  if(!events.some(e=>e.eventId===eventId)){
   events.push({token,eventId,createdAt:Date.now()});
   await chrome.storage.local.set({[AD_EVENTS]:events});
  }
  return {recorded:true};
 });
}
chrome.runtime.onMessageExternal.addListener((request,sender,sendResponse)=>{
 (async()=>{
  await idleReady;
  await authorizeIdleSender(chrome,manager,sender);
  if(["ads.identity","ads.displayed"].includes(request?.method))
   return idleAdRequest(request,sender);
  if(request?.method==="stats.local")return idleUsageRequest(sender);
  if(request?.method==="idle.remote")return remoteIdleResource(request);
  throw Error("Unsupported Idle message");
 })().then(result=>sendResponse({ok:true,result}),
  error=>sendResponse({ok:false,error:{message:error.message}}));
 return true;
});
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
 if(request?.method?.startsWith("ads.")||request?.method==="stats.local"){
  const url=sender?.url||"",prefix=chrome.runtime.getURL("helm.html")+"?";
  let idle=false;
  try{
   const parsed=new URL(url);
   idle=url.startsWith(prefix)&&parsed.searchParams.get("role")==="idle"&&!!parsed.searchParams.get("workspace");
  }catch{}
  if(!idle||!["ads.identity","ads.displayed","stats.local"].includes(request.method)){
   sendResponse({ok:false,error:{message:"Advertisement statistics require an idle page"}});
   return false;
  }
  (request.method==="stats.local"?idleUsageRequest(sender):idleAdRequest(request,sender)).then(result=>sendResponse({ok:true,result}),
   error=>sendResponse({ok:false,error:{message:error.message}}));
  return true;
 }
  if(request?.method?.startsWith("commerce.")){
    if(![chrome.runtime.getURL("actions.html")].includes(sender?.url)){
      sendResponse({ok:false,error:{message:"Commerce requests require the local Advance page"}});return false;
    }
    const task=(async()=>{
      // A managed Session must not select a host executable by navigating
      // its leased Tab to the Advance page.
      if(request.method==="commerce.request"&&request.args?.action?.startsWith("setup-")){
        const tab=sender.tab;
        if(!Number.isInteger(tab?.id))throw Error("Setup requires a user-owned Advance tab");
        const state=await control.status();
        const owned=state.sessions?.some(s=>s.tabId===tab.id||s.tabIds?.includes(tab.id));
        const config=await manager.loadConfig();
        const group=tab.groupId>=0?await chrome.tabGroups.get(tab.groupId):null;
        if(!state.connected||owned||manager.isOwnedTab(tab)||manager.inFlightTabIds.has(tab.id)||group&&Object.hasOwn(config.workspaces,group.title))
          throw Error("Setup requires a user-owned Advance tab");
      }
      return request.method==="commerce.status"?control.status().then(s=>({connected:s.connected,lastResult:s.lastResult,request:(s.request?.action?.startsWith("credits-")||["actions-catalog","pack-install","pack-remove","stats-status","setup-status","setup-improve-enable","setup-improve-disable","setup-healagent"].includes(s.request?.action))?s.request:null})):
      request.method==="commerce.request"?control.requestCommerce(request.args?.action,request.args?.cents,request.args?.slug,request.args?.version,request.args?.registry,request.args?.platform,request.args?.healagent):Promise.reject(Error("Unknown commerce request"));
    })();
    task.then(result=>sendResponse({ok:true,result}),error=>sendResponse({ok:false,error:{message:error.message}}));return true;
  }
  if(["workflows.request","workflows.status"].includes(request?.method)&&sender?.url===chrome.runtime.getURL("sidepanel.html")){
    // The side panel is an extension document with no tab, so a managed
    // Session can never host it; a sidepanel.html opened in a tab is refused.
    const task=(async()=>{
      if(sender.tab)throw Error("Workflows require the WebHelm side panel or a user-owned Advance tab");
      const state=await control.status();
      if(request.method==="workflows.status")return state;
      return control.requestWorkflow(request.args?.action,request.args?.runId,request.args?.stepId,request.args?.note,request.args?.start,request.args?.provider);
    })();
    task.then(result=>sendResponse({ok:true,result}),error=>sendResponse({ok:false,error:{message:error.message}}));return true;
  }
  if(request?.method?.startsWith("profiles.")||request?.method?.startsWith("vault.")||["workflows.request","workflows.status"].includes(request?.method)){
    const task=(async()=>{
      const tab=sender.tab,refusal=request.method.startsWith("workflows.")?"Workflows require the WebHelm side panel or a user-owned Advance tab":request.method.startsWith("vault.")?"The Vault can be changed only in a user-owned Advance tab":"Profile management requires a user-owned Advance tab";
      if(sender?.url!==chrome.runtime.getURL("actions.html")||!Number.isInteger(tab?.id))throw Error(refusal);
      const state=await control.status();
      const owned=state.sessions?.some(s=>s.tabId===tab.id||s.tabIds?.includes(tab.id));
      const config=await manager.loadConfig();
      const group=tab.groupId>=0?await chrome.tabGroups.get(tab.groupId):null;
      if(!state.connected||owned||manager.isOwnedTab(tab)||manager.inFlightTabIds.has(tab.id)||group&&Object.hasOwn(config.workspaces,group.title))
        throw Error(refusal);
      if(request.method==="profiles.status"||request.method==="workflows.status"||request.method==="vault.status")return state;
      if(request.method==="vault.request")return control.requestVault(request.args?.action,request.args?.vault);
      if(request.method==="profiles.request")return control.requestProfile(request.args?.action,request.args?.name,request.args?.newName);
      if(request.method==="workflows.request")return control.requestWorkflow(request.args?.action,request.args?.runId,request.args?.stepId,request.args?.note,request.args?.start,request.args?.provider);
      throw Error("Unknown Profile request");
    })();
    task.then(result=>sendResponse({ok:true,result}),error=>sendResponse({ok:false,error:{message:error.message}}));return true;
  }
  if (APPLICATION_ONLY_METHODS.has(request?.method)) {
    sendResponse({ok:false,error:{message:"Workspace management requires an application daemon API"}});
    return false;
  }
  if (request?.method?.startsWith("workspace.control.") &&
      (sender?.url !== chrome.runtime.getURL("popup.html") ||
        !["workspace.control.requestStop", "workspace.control.queueCancel", "workspace.control.status",
         "workspace.control.activateTab", "workspace.control.openQueue",
         "workspace.control.site.toggle", "workspace.control.site.addActive", "workspace.control.site.open",
         "workspace.control.site.remove", "workspace.control.site.resume", "workspace.control.design.exit",
         "workspace.control.design.quick"].includes(request.method))) {
    sendResponse({ok:false,error:{message:"WebHelm control actions require the toolbar popup"}});
    return false;
  }
  globalThis.browserWorkspaceManagerRpc(request).then(sendResponse);
  return true;
});

chrome.tabs.onCreated.addListener((tab) => {
  manager.inheritWorkspaceForCreatedTab(tab).then(scheduleBadge).catch((error) => {
    console.warn("WebHelm failed to inherit child tab group", error);
  });

  setTimeout(() => {
    manager.reconcileCreatedTab(tab.id).then(scheduleBadge).catch((error) => {
      if (!/No tab with id|Invalid tab ID/i.test(String(error?.message || error))) {
        console.warn("WebHelm failed delayed created-tab reconciliation", error);
      }
    });
  }, 150);
});

chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  manager.inheritNavigationTarget(details).then(scheduleBadge).catch((error) => {
    console.warn("WebHelm failed to inherit navigation target", error);
  });
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (changeInfo.title || changeInfo.status === "complete")
    rememberKeptSiteTitles(chrome,[tab]).catch(error=>console.warn("WebHelm title update failed",error));
  if (changeInfo.url || Object.prototype.hasOwnProperty.call(changeInfo, "groupId")) scheduleBadge();
  if (!Object.prototype.hasOwnProperty.call(changeInfo, "groupId") &&
      !/^chrome:\/\/(?:newtab|new-tab-page)(?:[/?#]|$)/.test(changeInfo.url || "")) return;
  manager.inheritWorkspaceForCreatedTab(tab).then(scheduleBadge).catch((error) => {
    console.warn("WebHelm failed to reconcile tab group ownership", error);
  });
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  manager.noteActivatedTab(activeInfo).catch((error) => {
    console.warn("WebHelm failed to record active tab context", error);
  });
});

chrome.tabs.onRemoved.addListener((_tabId, removeInfo) => {
  scheduleBadge();
  if (!removeInfo?.isWindowClosing) return;
  closingWindowIds.add(removeInfo.windowId);
  setTimeout(() => closingWindowIds.delete(removeInfo.windowId), 1000);
});

chrome.tabGroups.onRemoved.addListener((group) => {
  // Chrome also emits onRemoved while moving a group between windows, and
  // while a whole window is closing. Defer one turn so a moved group can
  // reappear, and preserve persisted workspaces across normal window closes.
  setTimeout(() => {
    if (closingWindowIds.has(group.windowId)) return;
    manager.removeDeletedGroup(group).then(scheduleBadge).catch((error) => {
      console.warn("WebHelm failed to remove deleted workspace", error);
    });
  }, 100);
});
