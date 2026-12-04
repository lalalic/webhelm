import { WorkspaceManager } from "./workspace-manager.mjs";
import { ControlChannel } from "./control-channel.mjs";
import { summarizeWorkspaces } from "./workspace-summary.mjs";
import { sessionBadge } from "./session-badge.mjs";
import { createControlRpc } from "./control-rpc.mjs";
import { DesignMode } from "./design-mode.mjs";
import { sitesWithStatus, siteIsOffline, rememberKeptSiteTitles } from "./site-registry.mjs";

const manager = new WorkspaceManager(chrome);
const control = new ControlChannel(chrome);
const design = new DesignMode(chrome, manager, control);
manager.setOwnershipProvider(async () => {
  const state = await control.status();
  return state.connected ? state.sessions : null;
});
const closingWindowIds = new Set();
let badgeTimer = null;
let lastOfflineIcon = null;

async function refreshBadge() {
  const {connected, sessionCount} = await control.status();
  const offlineSites = (await sitesWithStatus(chrome)).filter(siteIsOffline).length;
  const badge = sessionBadge({connected, sessionCount, offlineSites});
  const offlineIcon=offlineSites>0;
  if (lastOfflineIcon !== offlineIcon) {
    try {
      await chrome.action.setIcon({path:offlineIcon
        ? {16:"icons/webhelm-offline-16.png",32:"icons/webhelm-offline-32.png"}
        : {16:"icons/webhelm-16.png",32:"icons/webhelm-32.png"}});
      lastOfflineIcon=offlineIcon;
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

design.reconcile().then(() => manager.restoreConfiguredWorkspaces())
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

const controlRpc = createControlRpc({control, manager, design, summarizeWorkspaces, scheduleBadge});

globalThis.browserWorkspaceManagerRpc = async (request) => {
  try {
    await design.ready;
    const method = String(request?.method || "");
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
  "workspace.ensure", "workspace.migrateDefault",
  "workspace.acquire", "workspace.acquireIdentity",
  "workspace.release", "workspace.releaseAll",
]);
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if(request?.method?.startsWith("commerce.")){
    if(![chrome.runtime.getURL("actions.html")].includes(sender?.url)){
      sendResponse({ok:false,error:{message:"Commerce requests require the local Advance page"}});return false;
    }
    const task=request.method==="commerce.status"?control.status().then(s=>({connected:s.connected,lastResult:s.lastResult,request:(s.request?.action?.startsWith("credits-")||["actions-catalog","pack-install","pack-remove","stats-status","stats-enable","stats-disable"].includes(s.request?.action))?s.request:null})):
      request.method==="commerce.request"?control.requestCommerce(request.args?.action,request.args?.cents,request.args?.slug,request.args?.version,request.args?.registry,request.args?.platform):Promise.reject(Error("Unknown commerce request"));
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
         "workspace.control.site.remove", "workspace.control.site.resume", "workspace.control.design.toggle"].includes(request.method))) {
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
