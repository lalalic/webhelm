import {validIdleOrigin} from "./idle-bridge.mjs";
const STORAGE_KEY = "browserWorkspaceManager.v1";
export const PERSISTENT_IDLE_ORIGIN = "http://127.0.0.1:19481";
export const PERSISTENT_IDLE_KEY = "webhelm.idle-origin.v1";
const MIN_POOL_SIZE = 1;
const MAX_POOL_SIZE = 64;
export const EXTENSION_MANAGEMENT_RECENCY_MS = 15_000;
const ORPHAN_LEASE_GRACE_MS = 60_000;
const ORPHAN_OBSERVED_KEY = "webhelm.orphan-observed.v1";

class Mutex {
  constructor() { this.tail = Promise.resolve(); }
  async run(fn) {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const previous = this.tail;
    this.tail = previous.then(() => gate);
    await previous;
    try { return await fn(); } finally { release(); }
  }
}

export function normalizeWorkspaceName(value) {
  const name = String(value || "").trim();
  if (!name) throw new Error("Workspace name is required");
  if (name.length > 80) throw new Error("Workspace name must be at most 80 characters");
  return name;
}

export function normalizePoolSize(value, fallback = 8) {
  const number = Number(value ?? fallback);
  if (!Number.isInteger(number) || number < MIN_POOL_SIZE || number > MAX_POOL_SIZE) {
    throw new Error(`Pool size must be an integer between ${MIN_POOL_SIZE} and ${MAX_POOL_SIZE}`);
  }
  return number;
}

function queryString(workspace) {
  return new URLSearchParams({ workspace, role: "idle" }).toString();
}

export class WorkspaceState {
  constructor(chromeApi, { now = () => Date.now(), orphanGraceMs = ORPHAN_LEASE_GRACE_MS } = {}) {
    this.chrome = chromeApi;
    this.persistentIdleOrigin = null;
    this.now = now;
    this.orphanGraceMs = orphanGraceMs;
    this.getDaemonSessions = async () => null;
    this.workspaceLocks = new Map();
    this.orphanObserved = new Map();
    this.orphanObservedLoaded = false;
    this.inFlightTabIds = new Set();
    this.recentExtensionManagementByWindow = new Map();
    this.ownedTabIds = new Set();
    // Companion tabs in Design Mode share the group only for Chrome Split View.
    // They are never pooled, adopted, reclaimed or counted as capacity.
    this.designCompanionTabIds = new Set();
    this.designActiveGroupIds = new Set();
  }

  async loadPersistentIdleOrigin() {
    const saved = (await this.chrome.storage.local.get(PERSISTENT_IDLE_KEY))[PERSISTENT_IDLE_KEY];
    this.persistentIdleOrigin = validIdleOrigin(saved) ? saved : null;
    return this.persistentIdleOrigin;
  }

  async configureIdleOrigin(origin) {
    if(!validIdleOrigin(origin))throw Error("Invalid Idle origin");
    const saved=await this.loadPersistentIdleOrigin();
    if(saved&&saved!==origin)throw Error("Idle origin changed; explicit migration required");
    if(!saved)await this.chrome.storage.local.set({[PERSISTENT_IDLE_KEY]:origin});
    this.persistentIdleOrigin=origin;
    return {origin,dynamic:true};
  }

  setOwnershipProvider(provider) {
    this.getDaemonSessions = provider;
  }

  workspaceLock(name) {
    if (!this.workspaceLocks.has(name)) this.workspaceLocks.set(name, new Mutex());
    return this.workspaceLocks.get(name);
  }

  async loadOrphanObservations() {
    if (this.orphanObservedLoaded) return;
    this.orphanObservedLoaded = true;
    if (!this.chrome.storage.session) return;
    const saved = (await this.chrome.storage.session.get(ORPHAN_OBSERVED_KEY))[ORPHAN_OBSERVED_KEY] || {};
    this.orphanObserved = new Map(Object.entries(saved).map(([key, value]) => [key, Number(value)]));
  }

  async saveOrphanObservations() {
    if (!this.chrome.storage.session) return;
    await this.chrome.storage.session.set({[ORPHAN_OBSERVED_KEY]:Object.fromEntries(this.orphanObserved)});
  }

  async hasLivePopupOpener(tab, groupId, ownedIds) {
    if (this.tabUrl(tab) !== 'about:blank') return false;
    const visited = new Set([tab?.id]);
    let id = tab?.openerTabId;
    while (Number.isInteger(id) && !visited.has(id)) {
      visited.add(id);
      const opener = await this.chrome.tabs.get(id).catch(()=>null);
      if (!opener || opener.groupId !== groupId) return false;
      if (ownedIds.has(id)) return true;
      id = opener.openerTabId;
    }
    return false;
  }

  async recoverOrphanedLeases(name, { sessions = null, graceMs = this.orphanGraceMs } = {}) {
    await this.loadOrphanObservations();
    const normalizedName = normalizeWorkspaceName(name);
    const { entry } = await this.configuredWorkspace(normalizedName);
    if (!entry) return [];
    const group = await this.workspaceGroup(normalizedName);
    if (!group) return [];
    const daemonSessions = sessions ?? await this.getDaemonSessions();
    // A disconnected daemon cannot certify that an apparently leased tab is orphaned.
    if (!Array.isArray(daemonSessions)) return [];
    const ownedTabIds = new Set((daemonSessions || []).flatMap(session => [session.tabId, ...(session.tabIds || [])])
      .map(Number).filter(Number.isInteger));
    const tabs = await this.groupTabs(group.id);
    const candidates = tabs.filter(tab => {
      if (this.designCompanionTabIds.has(tab.id)) return false;
      const url = this.tabUrl(tab);
      const meta = this.parseManagedUrl(url);
      return url === 'about:blank' ||
        (meta?.workspace === normalizedName && meta.role === 'lease' && meta.tabId === String(tab.id));
    });
    const candidateIds = new Set(candidates.map(tab => tab.id));
    for (const key of this.orphanObserved.keys()) {
      const [workspace, id] = key.split('\0');
      if (workspace === normalizedName && !candidateIds.has(Number(id))) this.orphanObserved.delete(key);
    }
    await this.saveOrphanObservations();
    const recovered = [];
    for (const candidate of candidates) {
      const key = `${normalizedName}\0${candidate.id}`;
      if (ownedTabIds.has(candidate.id) || this.inFlightTabIds.has(candidate.id) ||
          await this.hasLivePopupOpener(candidate, group.id, ownedTabIds)) {
        this.orphanObserved.delete(key);
        continue;
      }
      const firstSeen = this.orphanObserved.get(key) ?? this.now();
      this.orphanObserved.set(key, firstSeen);
      await this.saveOrphanObservations();
      if (this.now() - firstSeen < graceMs) continue;

      // Re-read both Chrome ownership and the daemon's current session list
      // immediately before navigating. The workspace lock excludes acquisition.
      const current = await this.chrome.tabs.get(candidate.id).catch(() => null);
      const currentUrl = this.tabUrl(current);
      const currentMeta = this.parseManagedUrl(currentUrl);
      const stillCandidate = !this.designCompanionTabIds.has(candidate.id) && current?.groupId === group.id && (currentUrl === 'about:blank' ||
        (currentMeta?.workspace === normalizedName && currentMeta.role === 'lease' && currentMeta.tabId === String(current.id)));
      const latestSessions = await this.getDaemonSessions();
      if (!Array.isArray(latestSessions)) continue;
      const latestOwnedIds = new Set(latestSessions.flatMap(session =>
        [session.tabId, ...(session.tabIds || [])]).map(Number).filter(Number.isInteger));
      if (!stillCandidate || latestOwnedIds.has(candidate.id) ||
          this.inFlightTabIds.has(candidate.id) ||
          await this.hasLivePopupOpener(current, group.id, latestOwnedIds)) {
        if (!stillCandidate) this.orphanObserved.delete(key);
        continue;
      }
      await this.chrome.tabs.update(candidate.id, { url: this.idleUrl(normalizedName), active: false });
      const idle = await this.waitForIdleTab(candidate.id, normalizedName);
      this.markOwned(idle.id);
      this.orphanObserved.delete(key);
      await this.saveOrphanObservations();
      recovered.push({ workspace: normalizedName, tabId: candidate.id, recovered: true });
    }
    return recovered;
  }

  async recoverConfiguredOrphans() {
    const config = await this.loadConfig();
    const recovered = [];
    for (const name of Object.keys(config.workspaces || {}).sort()) {
      recovered.push(...await this.workspaceLock(name).run(() => this.recoverOrphanedLeases(name)));
    }
    return recovered;
  }

  isOwnedTab(tab) {
    const tabId = Number(tab?.id);
    if (Number.isInteger(tabId) && this.ownedTabIds.has(tabId)) return true;
    const meta = this.parseManagedUrl(this.tabUrl(tab));
    return Boolean(meta?.workspace);
  }

  markOwned(tabId) {
    const id = Number(tabId);
    if (Number.isInteger(id)) this.ownedTabIds.add(id);
  }

  idleUrl(workspace) {
    const origin = this.persistentIdleOrigin;
    return origin
      ? `${origin}/helm.html?${queryString(workspace)}`
      : this.chrome.runtime.getURL(`helm.html?${queryString(workspace)}`);
  }

  identityTitle(tabId) {
    return `__WEBHELM_TAB_${tabId}__`;
  }

  identityUrl(workspace, tabId) {
    const query = new URLSearchParams({
      workspace,
      role: "lease",
      tabId: String(tabId),
    }).toString();
    return this.persistentIdleOrigin
      ? `${this.persistentIdleOrigin}/helm.html?${query}`
      : this.chrome.runtime.getURL(`helm.html?${query}`);
  }

  parseManagedUrl(url) {
    try {
      const parsed = new URL(url);
      const own = new URL(this.chrome.runtime.getURL("helm.html"));
      if ((parsed.origin !== own.origin &&
           !(this.persistentIdleOrigin && parsed.origin === this.persistentIdleOrigin)) ||
          !["/helm.html", "/workspace.html"].includes(parsed.pathname)) return null;
      return {
        workspace: parsed.searchParams.get("workspace") || "",
        role: parsed.searchParams.get("role") || "",
        tabId: parsed.searchParams.get("tabId") || "",
      };
    } catch {
      return null;
    }
  }

  async loadConfig() {
    const stored = (await this.chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY];
    return stored && typeof stored === "object" ? stored : { workspaces: {} };
  }

  async saveConfig(config) {
    await this.chrome.storage.local.set({ [STORAGE_KEY]: config });
  }

  async configuredWorkspace(name) {
    const config = await this.loadConfig();
    return { config, entry: config.workspaces[name] || null };
  }

  async setPoolSize(name, poolSize) {
    const { config, entry } = await this.configuredWorkspace(name);
    config.workspaces[name] = { ...(entry || {}), poolSize };
    await this.saveConfig(config);
  }

  async configure(name, {showInMenu, blockRuntimeRestart} = {}) {
    const normalizedName = normalizeWorkspaceName(name);
    if ((showInMenu !== undefined && typeof showInMenu !== 'boolean') ||
        (showInMenu === undefined && blockRuntimeRestart === undefined)) throw Error('showInMenu must be a boolean');
    if (blockRuntimeRestart !== undefined && typeof blockRuntimeRestart !== 'boolean') throw Error('blockRuntimeRestart must be a boolean');
    return this.workspaceLock(normalizedName).run(async () => {
      const { config, entry } = await this.configuredWorkspace(normalizedName);
      if (!entry) throw Error(`Workspace ${normalizedName} does not exist`);
      config.workspaces[normalizedName] = {...entry,
        ...(showInMenu === undefined ? {} : {showInMenu}),
        ...(blockRuntimeRestart === undefined ? {} : {blockRuntimeRestart})};
      await this.saveConfig(config);
      // Visibility is presentation-only: never navigate, close or regroup tabs.
      return this.status(normalizedName);
    });
  }

  async removeConfig(name) {
    const config = await this.loadConfig();
    delete config.workspaces[name];
    await this.saveConfig(config);
  }

  async removeDeletedGroup(group) {
    const name = String(group?.title || "").trim();
    if (!name) return null;

    const { entry } = await this.configuredWorkspace(name);
    if (!entry) return null;

    const remaining = await this.workspaceGroup(name);
    if (remaining) return null;

    await this.removeConfig(name);
    return { name, deleted: true };
  }

  async workspaceGroup(name) {
    const groups = await this.chrome.tabGroups.query({});
    const matches = groups.filter((group) => group.title === name);
    if (matches.length > 1) {
      throw new Error(`Workspace ${name} is ambiguous: ${matches.length} groups have that title`);
    }
    return matches[0] || null;
  }

  async groupTabs(groupId) {
    if (!Number.isInteger(groupId) || groupId < 0) return [];
    return await this.chrome.tabs.query({ groupId });
  }

  // New groups belong immediately after pinned tabs, regardless of Chrome's
  // insertion policy. Existing groups keep their order on restore and lease.
  async positionNewGroupLeftmost(groupId) {
    const groupTabs = await this.groupTabs(groupId);
    if (!groupTabs.length) return;
    const windowTabs = await this.chrome.tabs.query({ windowId: groupTabs[0].windowId });
    const firstUnpinned = windowTabs.filter(tab => tab.pinned).length;
    await this.chrome.tabGroups.move(groupId, { index: firstUnpinned });
  }

  tabUrl(tab) {
    return String(tab?.pendingUrl || tab?.url || "");
  }

  isExtensionManagementUrl(url) {
    return /^chrome:\/\/extensions(?:\/|\?|#|$)/.test(String(url || ""));
  }

  isExtensionPageUrl(url) {
    return /^chrome-extension:\/\//.test(String(url || ""));
  }

  async noteActivatedTab(activeInfo, now = Date.now()) {
    const tabId = Number(activeInfo?.tabId);
    const windowId = Number(activeInfo?.windowId);
    if (!Number.isInteger(tabId) || !Number.isInteger(windowId)) return null;
    if (typeof this.chrome.tabs.get !== "function") return null;

    const tab = await this.chrome.tabs.get(tabId);
    if (!this.isExtensionManagementUrl(this.tabUrl(tab))) return null;

    this.recentExtensionManagementByWindow.set(windowId, now);
    return { windowId, tabId, recordedAt: now };
  }

  async uniqueConfiguredWorkspace() {
    const config = await this.loadConfig();
    const names = Object.keys(config.workspaces || {});
    if (!names.length) return null;

    const groups = await this.chrome.tabGroups.query({});
    const candidates = [];
    for (const name of names) {
      const matches = groups.filter((group) => group.title === name);
      if (matches.length > 1) {
        throw new Error(`Workspace ${name} is ambiguous: ${matches.length} groups have that title`);
      }
      if (matches[0]) {
        candidates.push({
          group: matches[0],
          entry: config.workspaces[name],
        });
      }
    }
    return candidates.length === 1 ? candidates[0] : null;
  }

}
