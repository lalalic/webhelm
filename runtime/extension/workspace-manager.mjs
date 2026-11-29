const STORAGE_KEY = "browserWorkspaceManager.v1";
const MIN_POOL_SIZE = 1;
const MAX_POOL_SIZE = 64;
const EXTENSION_MANAGEMENT_RECENCY_MS = 15_000;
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

export class WorkspaceManager {
  constructor(chromeApi, { now = () => Date.now(), orphanGraceMs = ORPHAN_LEASE_GRACE_MS } = {}) {
    this.chrome = chromeApi;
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
      if (ownedTabIds.has(candidate.id) || this.inFlightTabIds.has(candidate.id)) {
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
      if (!stillCandidate || latestSessions.some(session =>
          Number(session.tabId) === candidate.id || (session.tabIds || []).some(tabId => Number(tabId) === candidate.id)) ||
          this.inFlightTabIds.has(candidate.id)) {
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
    return this.chrome.runtime.getURL(`helm.html?${queryString(workspace)}`);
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
    return this.chrome.runtime.getURL(`helm.html?${query}`);
  }

  parseManagedUrl(url) {
    try {
      const parsed = new URL(url);
      const own = new URL(this.chrome.runtime.getURL("helm.html"));
      if (parsed.origin !== own.origin ||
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

  async configure(name, {showInMenu} = {}) {
    const normalizedName = normalizeWorkspaceName(name);
    if (typeof showInMenu !== 'boolean') throw Error('showInMenu must be a boolean');
    return this.workspaceLock(normalizedName).run(async () => {
      const { config, entry } = await this.configuredWorkspace(normalizedName);
      if (!entry) throw Error(`Workspace ${normalizedName} does not exist`);
      config.workspaces[normalizedName] = {...entry, showInMenu};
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

  async inheritNavigationTarget(details) {
    const sourceTabId = Number(details?.sourceTabId);
    const tabId = Number(details?.tabId);
    if (!Number.isInteger(sourceTabId) || !Number.isInteger(tabId)) return null;

    const [source, target] = await Promise.all([
      this.chrome.tabs.get(sourceTabId),
      this.chrome.tabs.get(tabId),
    ]);
    if (!this.isOwnedTab(source)) return null;

    const groupId = Number(source.groupId);
    if (!Number.isInteger(groupId) || groupId < 0) return null;

    const groups = await this.chrome.tabGroups.query({});
    const group = groups.find((candidate) => candidate.id === groupId);
    if (!group?.title) return null;

    const { entry } = await this.configuredWorkspace(group.title);
    if (!entry) return null;

    this.markOwned(tabId);
    await this.chrome.tabs.group({ groupId, tabIds: [tabId] });

    const tabs = await this.groupTabs(groupId);
    if (this.poolTabCount(tabs) > entry.poolSize) {
      const { idle } = this.classify(group.title, tabs);
      const removable = idle.find((candidate) => candidate.id !== tabId);
      if (removable) await this.chrome.tabs.remove(removable.id);
    }

    await this.chrome.tabGroups.update(groupId, {
      title: group.title,
      collapsed: !this.designActiveGroupIds.has(group.id),
    });

    return {
      workspace: group.title,
      groupId,
      tabId,
      sourceTabId,
      adoptionReason: "navigation-target",
    };
  }

  async inheritWorkspaceForCreatedTab(tab) {
    const tabId = Number(tab?.id);
    const openerTabId = Number(tab?.openerTabId);
    if (!Number.isInteger(tabId)) return null;

    const allTabs = await this.chrome.tabs.query({});
    const tabsById = new Map(allTabs.map((candidate) => [candidate.id, candidate]));
    const groups = await this.chrome.tabGroups.query({});
    const groupsById = new Map(groups.map((candidate) => [candidate.id, candidate]));

    // Chrome can give a browser-created New Tab an opener in the active
    // managed group. A New Tab page is not a site-created child session.
    // Use the latest snapshot because group and URL events can arrive separately.
    tab = tabsById.get(tabId) || tab;
    if (/^chrome:\/\/(?:newtab|new-tab-page)(?:[/?#]|$)/.test(this.tabUrl(tab))) {
      if (this.isOwnedTab(tab) || this.designCompanionTabIds.has(tabId)) return null;
      const group = groupsById.get(tab.groupId);
      if (group?.title && (await this.configuredWorkspace(group.title)).entry) {
        const current = await this.chrome.tabs.get(tabId);
        if (current.groupId === group.id && !this.isOwnedTab(current) &&
            !this.designCompanionTabIds.has(tabId)) {
          await this.chrome.tabs.ungroup([tabId]);
          return { workspace: group.title, groupId: group.id, tabId, releasedUnexpected: true };
        }
      }
      return null;
    }

    let ancestor = Number.isInteger(openerTabId) ? tabsById.get(openerTabId) : null;
    const visited = new Set();
    let inherited = null;
    let extensionManagementAncestor = null;

    while (ancestor && !visited.has(ancestor.id)) {
      visited.add(ancestor.id);

      if (this.isExtensionManagementUrl(this.tabUrl(ancestor))) {
        extensionManagementAncestor = ancestor;
      }

      if (this.isOwnedTab(ancestor) && Number.isInteger(ancestor.groupId) && ancestor.groupId >= 0) {
        const group = groupsById.get(ancestor.groupId);
        if (group?.title) {
          const { entry } = await this.configuredWorkspace(group.title);
          if (entry) {
            inherited = { ancestor, group, entry };
            break;
          }
        }
      }

      const parentId = Number(ancestor.openerTabId);
      ancestor = Number.isInteger(parentId) ? tabsById.get(parentId) : null;
    }

    let adoptionReason = "workspace-opener";
    if (!inherited && this.isExtensionPageUrl(this.tabUrl(tab))) {
      const windowId = Number(tab?.windowId);
      const recentManagementAt = Number.isInteger(windowId)
        ? this.recentExtensionManagementByWindow.get(windowId)
        : null;
      const hasRecentManagementContext =
        Number.isFinite(recentManagementAt) &&
        Date.now() - recentManagementAt <= EXTENSION_MANAGEMENT_RECENCY_MS;

      if (extensionManagementAncestor || hasRecentManagementContext) {
        const candidate = await this.uniqueConfiguredWorkspace();
        if (candidate) {
          inherited = {
            ancestor: extensionManagementAncestor,
            group: candidate.group,
            entry: candidate.entry,
          };
          adoptionReason = extensionManagementAncestor
            ? "extension-management-opener"
            : "recent-extension-management";
        }
      }
    }

    if (!inherited) {
      if (this.designCompanionTabIds.has(tabId)) return { tabId, companion: true };
      if (this.isOwnedTab(tab)) return {
        tabId,
        owned: true,
      };

      const groupId = Number(tab?.groupId);
      const group = Number.isInteger(groupId) && groupId >= 0
        ? groupsById.get(groupId)
        : null;
      if (group?.title) {
        const { entry } = await this.configuredWorkspace(group.title);
        const meta = this.parseManagedUrl(this.tabUrl(tab));
        if (entry && meta?.workspace !== group.title) {
          await this.chrome.tabs.ungroup([tabId]);
          return {
            workspace: group.title,
            groupId,
            tabId,
            releasedUnexpected: true,
          };
        }
      }
      return null;
    }

    const { ancestor: workspaceAncestor, group, entry } = inherited;
    this.markOwned(tabId);
    await this.chrome.tabs.group({ groupId: group.id, tabIds: [tabId] });

    const tabs = await this.groupTabs(group.id);
    if (this.poolTabCount(tabs) > entry.poolSize) {
      const { idle } = this.classify(group.title, tabs);
      const removable = idle.find((candidate) => candidate.id !== tabId);
      if (removable) await this.chrome.tabs.remove(removable.id);
    }

    await this.chrome.tabGroups.update(group.id, {
      title: group.title,
      collapsed: !this.designActiveGroupIds.has(group.id),
    });

    const result = {
      workspace: group.title,
      groupId: group.id,
      tabId,
      inheritedFromTabId: Number.isInteger(openerTabId) ? openerTabId : null,
      workspaceAncestorTabId: workspaceAncestor?.id ?? null,
    };
    if (adoptionReason !== "workspace-opener") result.adoptionReason = adoptionReason;
    return result;
  }

  async reconcileCreatedTab(tabId) {
    const id = Number(tabId);
    if (!Number.isInteger(id)) return null;
    const tab = await this.chrome.tabs.get(id);
    return await this.inheritWorkspaceForCreatedTab(tab);
  }

  // A group membership or an old "marker" URL is not a free lease. The
  // actual extension idle page must be visible, with no navigation pending.
  isIdleWorkspaceTab(name, tab) {
    const meta = this.parseManagedUrl(this.tabUrl(tab));
    return meta?.workspace === name && meta.role === "idle" &&
      !this.inFlightTabIds.has(tab.id) && !tab.pendingUrl &&
      tab.status !== "loading";
  }

  poolTabCount(tabs) { return tabs.filter(tab => !this.designCompanionTabIds.has(tab.id)).length; }

  classify(name, tabs) {
    const idle = [], leased = [];
    for (const tab of tabs) {
      if (this.designCompanionTabIds.has(tab.id)) continue;
      (this.isIdleWorkspaceTab(name, tab) ? idle : leased).push(tab);
    }
    return { idle, leased };
  }

  async occupiedSessionTabIds(excludedTabIds = []) {
    const ids = new Set(excludedTabIds.map(Number).filter(Number.isInteger));
    // The daemon supplies the current leases with each allocation RPC; its
    // live Session table is authoritative even if Chrome still shows idle.
    // Include the extension control snapshot as an additional safety fence.
    const sessions = await this.getDaemonSessions();
    if (Array.isArray(sessions)) {
      for (const session of sessions) {
        for (const id of [session.tabId, ...(session.tabIds || [])]) {
          if (Number.isInteger(Number(id)) && id !== null) ids.add(Number(id));
        }
      }
    }
    return ids;
  }

  async waitForIdentityTab(tabId, workspace, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const tab = await this.chrome.tabs.get(tabId);
      const meta = this.parseManagedUrl(this.tabUrl(tab));
      if (meta?.workspace === workspace && meta.role === "lease" &&
          meta.tabId === String(tabId) && !tab.pendingUrl) return tab;
      if (Date.now() >= deadline)
        throw new Error(`Timed out waiting for workspace ${workspace} lease identity ${tabId}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }

  async waitForIdleTab(tabId, workspace, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const tabs = await this.chrome.tabs.query({});
      const tab = tabs.find((candidate) => candidate.id === tabId);
      if (tab && this.isIdleWorkspaceTab(workspace, tab)) return tab;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for workspace ${workspace} idle tab ${tabId}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async createGroup(name, poolSize) {
    // Chrome groups are created by grouping a tab. Keep one seed tab so the
    // workspace has an identity, then grow the physical pool on demand.
    const created = [await this.chrome.tabs.create({
      url: this.idleUrl(name),
      active: false,
    })];
    for (const tab of created) this.markOwned(tab.id);
    const groupId = await this.chrome.tabs.group({ tabIds: created.map((tab) => tab.id) });
    await this.chrome.tabGroups.update(groupId, { title: name, collapsed: !this.designActiveGroupIds.has(groupId) });
    await this.positionNewGroupLeftmost(groupId);
    for (const tab of created) await this.waitForIdleTab(tab.id, name);
    return await this.status(name);
  }

  async ensureWorkspace(name, poolSize = null, showInMenu = undefined) {
    const normalizedName = normalizeWorkspaceName(name);
    const { entry } = await this.configuredWorkspace(normalizedName);
    const wanted = normalizePoolSize(poolSize, entry?.poolSize ?? 8);
    if (showInMenu !== undefined && typeof showInMenu !== 'boolean')
      throw Error('showInMenu must be a boolean');
    if (!entry || entry.poolSize !== wanted || (showInMenu !== undefined && entry.showInMenu !== showInMenu)) {
      const {config} = await this.configuredWorkspace(normalizedName);
      config.workspaces[normalizedName] = {...(entry || {}), poolSize:wanted,
        ...(showInMenu === undefined ? {} : {showInMenu})};
      await this.saveConfig(config);
    }

    const group = await this.workspaceGroup(normalizedName);
    if (!group) return await this.createGroup(normalizedName, wanted);

    await this.chrome.tabGroups.update(group.id, { title: normalizedName, collapsed: !this.designActiveGroupIds.has(group.id) });
    await this.reconcilePool(normalizedName, group.id, wanted);
    return await this.status(normalizedName);
  }

  async reconcilePool(name, groupId, poolSize) {
    const tabs = await this.groupTabs(groupId);
    const { idle } = this.classify(name, tabs);

    // poolSize is a maximum concurrent capacity, not a target tab count.
    // Only remove surplus idle tabs when shrinking; never refill a lazy pool.
    if (this.poolTabCount(tabs) > poolSize && idle.length) {
      const removable = Math.min(idle.length, this.poolTabCount(tabs) - poolSize);
      await this.chrome.tabs.remove(idle.slice(0, removable).map((tab) => tab.id));
    }

    await this.chrome.tabGroups.update(groupId, { title: name, collapsed: !this.designActiveGroupIds.has(groupId) });
  }

  async status(name) {
    const normalizedName = normalizeWorkspaceName(name);
    const { entry } = await this.configuredWorkspace(normalizedName);
    if (!entry) return { name: normalizedName, initialized: false };

    const group = await this.workspaceGroup(normalizedName);
    if (!group) {
      return {
        name: normalizedName,
        initialized: false,
        poolSize: entry.poolSize,
        showInMenu: entry.showInMenu !== false,
        reason: "group-missing",
      };
    }

    const tabs = await this.groupTabs(group.id);
    const { idle, leased } = this.classify(normalizedName, tabs);
    return {
      name: normalizedName,
      initialized: true,
      groupId: group.id,
      poolSize: entry.poolSize,
      showInMenu: entry.showInMenu !== false,
      maxCapacity: entry.poolSize,
      physicalTabs: this.poolTabCount(tabs),
      idle: idle.length,
      leased: leased.length,
      tabIds: tabs.filter(tab => !this.designCompanionTabIds.has(tab.id)).map((tab) => tab.id),
      idleTabIds: idle.map((tab) => tab.id),
      leasedTabIds: leased.map((tab) => tab.id),
      tabs: tabs.filter(tab => !this.designCompanionTabIds.has(tab.id)).map((tab) => ({
        tabId: tab.id,
        groupId: tab.groupId,
        title: tab.title || "",
        url: tab.url || "",
        active: Boolean(tab.active),
      })),
      collapsed: Boolean(group.collapsed),
    };
  }

  async restoreConfiguredWorkspaces() {
    const config = await this.loadConfig();
    const restored = [];
    for (const name of Object.keys(config.workspaces || {}).sort()) {
      restored.push(await this.ensureWorkspace(name));
    }
    return { workspaces: restored };
  }

  async list() {
    const config = await this.loadConfig();
    const result = [];
    for (const name of Object.keys(config.workspaces).sort()) {
      result.push(await this.status(name));
    }
    return { workspaces: result };
  }

  // The legacy default group is only renamed after all its tabs return idle.
  // Preserve configured custom workspaces, old leased tabs and Chrome tab IDs.
  async migrateDefaultWorkspace(activeLegacySessions = 0) {
    const oldName = "Harness", newName = "WebHelm";
    const config = await this.loadConfig();
    if (!config.workspaces[oldName]) return {name: newName, migrated: false};
    if (config.workspaces[newName]) return {name: newName, migrated: false, legacyPreserved: true};
    if (activeLegacySessions > 0) return {name: oldName, deferred: "active-sessions"};
    const group = await this.workspaceGroup(oldName);
    const tabs = group ? await this.groupTabs(group.id) : [];
    if (group && this.classify(oldName, tabs).leased.length)
      return {name: oldName, deferred: "leased-tabs"};

    // URL ownership and group identity change together. If navigation fails,
    // restore both before retrying so no lease is silently adopted.
    const updated = [];
    try {
      // Mark existing legacy tabs as owned before their URLs change. Chrome
      // can emit grouping callbacks mid-migration.
      for (const tab of tabs) this.markOwned(tab.id);
      if (group) await this.chrome.tabGroups.update(group.id, {title: newName});
      for (const tab of tabs) {
        await this.chrome.tabs.update(tab.id, {url: this.idleUrl(newName), active: false});
        updated.push(tab);
      }
      config.workspaces[newName] = config.workspaces[oldName];
      delete config.workspaces[oldName];
      await this.saveConfig(config);
      return {name: newName, migrated: true, migratedTabs: updated.length};
    } catch(error) {
      if (group) await this.chrome.tabGroups.update(group.id, {title: oldName}).catch(() => {});
      for (const tab of updated) {
        await this.chrome.tabs.update(tab.id,{url: tab.url,active:false}).catch(() => {});
      }
      throw error;
    }
  }

  async ensure(name, defaultPoolSize = 8) {
    const normalizedName = normalizeWorkspaceName(name);
    const { entry } = await this.configuredWorkspace(normalizedName);
    if (entry) return await this.ensureWorkspace(normalizedName);
    return await this.ensureWorkspace(
      normalizedName,
      normalizePoolSize(defaultPoolSize),
    );
  }

  async create(name, poolSize = 8, showInMenu = undefined) {
    return await this.ensureWorkspace(name, normalizePoolSize(poolSize), showInMenu);
  }

  async resize(name, poolSize) {
    const normalizedName = normalizeWorkspaceName(name);
    const wanted = normalizePoolSize(poolSize);
    await this.setPoolSize(normalizedName, wanted);
    return await this.ensureWorkspace(normalizedName, wanted);
  }

  async acquireIdentity(name, excludedTabIds = []) {
    const normalizedName = normalizeWorkspaceName(name);
    return await this.workspaceLock(normalizedName).run(async () => {
    // Leasing may allocate a Tab inside an existing Workspace, but must never
    // provision a new Workspace as a side effect. Only app-owned creation can.
    const { entry } = await this.configuredWorkspace(normalizedName);
    if (!entry)
      throw new Error(`Workspace ${normalizedName} does not exist; an application must provision it first`);
    // Previously provisioned workspaces may restore a missing physical group
    // from their durable configuration; this never creates a new name.
    const ready = await this.ensureWorkspace(normalizedName);
    await this.recoverOrphanedLeases(normalizedName);
    const tabs = await this.groupTabs(ready.groupId);
    const { idle, leased } = this.classify(normalizedName, tabs);
    const occupied = await this.occupiedSessionTabIds(excludedTabIds);
    const free = idle.filter(tab => !occupied.has(tab.id));
    // A Session-owned tab that temporarily displays role=idle still occupies
    // pool capacity and must never be recycled into a second Session.
    if (!free.length && leased.length + (idle.length - free.length) >= ready.poolSize) {
      throw new Error(`Workspace ${normalizedName} pool is exhausted at size ${ready.poolSize}`);
    }

    let tab = free[0];
    if (!tab) {
      tab = await this.chrome.tabs.create({
        url: this.idleUrl(normalizedName),
        active: false,
      });
      this.markOwned(tab.id);
      await this.chrome.tabs.group({ groupId: ready.groupId, tabIds: [tab.id] });
      tab = await this.waitForIdleTab(tab.id, normalizedName);
    }

    this.markOwned(tab.id);
    this.inFlightTabIds.add(tab.id);
    const identityTitle = this.identityTitle(tab.id);
    const identityUrl = this.identityUrl(normalizedName, tab.id);
    let updated;
    try {
      await this.chrome.tabs.update(tab.id, { url: identityUrl, active: false });
      // Do not release the allocation fence while Chrome still exposes the
      // old idle URL. An overlapping allocation must not see this tab as free.
      updated = await this.waitForIdentityTab(tab.id, normalizedName);
      await this.chrome.tabGroups.update(ready.groupId, { title: normalizedName, collapsed: !this.designActiveGroupIds.has(ready.groupId) });
    } finally { this.inFlightTabIds.delete(tab.id); }
    return {
      workspace: normalizedName,
      groupId: ready.groupId,
      tabId: updated.id,
      identityTitle,
      identityUrl,
      idleUrl: this.idleUrl(normalizedName),
      active: Boolean(updated.active),
    };
    });
  }

  async acquire(name, url, excludedTabIds = []) {
    const normalizedName = normalizeWorkspaceName(name);
    const parsed = new URL(String(url || ""));
    if (!["http:", "https:", "chrome-extension:"].includes(parsed.protocol)) {
      throw new Error("Workspace acquire requires an http(s) or chrome-extension URL");
    }
    return await this.workspaceLock(normalizedName).run(async () => {

    // Leasing may allocate a Tab inside an existing Workspace, but must never
    // provision a new Workspace as a side effect. Only app-owned creation can.
    const { entry } = await this.configuredWorkspace(normalizedName);
    if (!entry)
      throw new Error(`Workspace ${normalizedName} does not exist; an application must provision it first`);
    // Previously provisioned workspaces may restore a missing physical group
    // from their durable configuration; this never creates a new name.
    const ready = await this.ensureWorkspace(normalizedName);
    await this.recoverOrphanedLeases(normalizedName);
    const tabs = await this.groupTabs(ready.groupId);
    const { idle, leased } = this.classify(normalizedName, tabs);
    const occupied = await this.occupiedSessionTabIds(excludedTabIds);
    const free = idle.filter(tab => !occupied.has(tab.id));
    // A Session-owned tab that temporarily displays role=idle still occupies
    // pool capacity and must never be recycled into a second Session.
    if (!free.length && leased.length + (idle.length - free.length) >= ready.poolSize) {
      throw new Error(`Workspace ${normalizedName} pool is exhausted at size ${ready.poolSize}`);
    }

    let tab = free[0];
    if (!tab) {
      tab = await this.chrome.tabs.create({
        url: this.idleUrl(normalizedName),
        active: false,
      });
      // Group reconciliation can fire before the extension idle URL is visible.
      // Mark ownership first so a legitimate WebHelm lease is not ejected.
      this.markOwned(tab.id);
      await this.chrome.tabs.group({ groupId: ready.groupId, tabIds: [tab.id] });
      tab = await this.waitForIdleTab(tab.id, normalizedName);
    }
    this.markOwned(tab.id);
    this.inFlightTabIds.add(tab.id);
    try {
      const updated = await this.chrome.tabs.update(tab.id, { url: parsed.href, active: false });
      await this.chrome.tabGroups.update(ready.groupId, { title: normalizedName, collapsed: !this.designActiveGroupIds.has(ready.groupId) });
      return {
        workspace: normalizedName,
        groupId: ready.groupId,
        tabId: updated.id,
        url: updated.url || parsed.href,
        active: Boolean(updated.active),
      };
    } finally { this.inFlightTabIds.delete(tab.id); }
    });
  }

  async release(name, tabId) {
    const normalizedName = normalizeWorkspaceName(name);
    return this.workspaceLock(normalizedName).run(async () => {
    const ready = await this.ensureWorkspace(normalizedName);
    const wanted = Number(tabId);
    const tabs = await this.groupTabs(ready.groupId);
    if (!tabs.some((tab) => tab.id === wanted)) {
      throw new Error(`Tab ${wanted} is not owned by workspace ${normalizedName}`);
    }

    if (this.poolTabCount(tabs) > ready.poolSize) {
      await this.chrome.tabs.remove(wanted);
    } else {
      try {
        await this.chrome.tabs.update(wanted, {
          url: this.idleUrl(normalizedName),
          active: false,
        });
        await this.waitForIdleTab(wanted, normalizedName);
      } catch {
        // Legacy/unowned leases may refuse or fail to finish navigation back to
        // the extension idle page. Preserve pool capacity by creating a clean
        // idle replacement in the same group before removing the stale tab.
        const replacement = await this.chrome.tabs.create({
          url: this.idleUrl(normalizedName),
          active: false,
        });
        this.markOwned(replacement.id);
        await this.chrome.tabs.group({ groupId: ready.groupId, tabIds: [replacement.id] });
        await this.waitForIdleTab(replacement.id, normalizedName);
        await this.chrome.tabs.remove(wanted);
      }
    }
    await this.chrome.tabGroups.update(ready.groupId, { title: normalizedName, collapsed: !this.designActiveGroupIds.has(ready.groupId) });
    return { workspace: normalizedName, tabId: wanted, released: true };
    });
  }

  async releaseAll() {
    const config = await this.loadConfig();
    const released = [];

    for (const name of Object.keys(config.workspaces || {}).sort()) {
      const group = await this.workspaceGroup(name);
      if (!group) continue;

      // Snapshot first because release() mutates the group as tabs return idle
      // or are removed when the group is above its configured capacity.
      const tabs = await this.groupTabs(group.id);
      const { leased } = this.classify(name, tabs);
      for (const tab of leased) {
        await this.release(name, tab.id);
        released.push({ workspace: name, tabId: tab.id });
      }

      // Chrome destroys a tab group when it becomes empty. Release-all must
      // preserve workspace identity, so re-ensure the workspace after the
      // release pass and leave at least one idle seed tab if necessary.
      await this.ensureWorkspace(name);
    }

    return {
      released,
      releasedCount: released.length,
    };
  }

  async delete(name, force = false) {
    const normalizedName = normalizeWorkspaceName(name);
    const state = await this.status(normalizedName);
    if (!state.initialized) {
      await this.removeConfig(normalizedName);
      return { name: normalizedName, deleted: true };
    }
    if (state.leasedTabIds.length && !force) {
      throw new Error(`Workspace ${normalizedName} has ${state.leasedTabIds.length} leased tabs`);
    }

    const tabs = await this.groupTabs(state.groupId);
    if (tabs.length) await this.chrome.tabs.remove(tabs.filter(tab => !this.designCompanionTabIds.has(tab.id)).map((tab) => tab.id));
    await this.removeConfig(normalizedName);
    return { name: normalizedName, deleted: true };
  }

  async rpc(request) {
    const method = String(request?.method || "");
    const args = request?.args || {};
    if (method === "workspace.create") return await this.create(args.name, args.poolSize, args.showInMenu);
    if (method === "workspace.configure") return await this.configure(args.name, {showInMenu:args.showInMenu});
    if (method === "workspace.ensure") return await this.ensure(args.name, args.poolSize);
    if (method === "workspace.status") return await this.status(args.name);
    if (method === "workspace.list") return await this.list();
    if (method === "workspace.migrateDefault") return await this.migrateDefaultWorkspace(Number(args.activeLegacySessions || 0));
    if (method === "workspace.acquire") return await this.acquire(args.name, args.url, args.excludedTabIds || []);
    if (method === "workspace.acquireIdentity") return await this.acquireIdentity(args.name, args.excludedTabIds || []);
    if (method === "workspace.release") return await this.release(args.name, args.tabId);
    if (method === "workspace.releaseAll") return await this.releaseAll();
    if (method === "workspace.resize") return await this.resize(args.name, args.poolSize);
    if (method === "workspace.delete") return await this.delete(args.name, Boolean(args.force));
    throw new Error(`Unknown workspace method: ${method}`);
  }
}
