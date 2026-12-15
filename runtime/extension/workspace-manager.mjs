import {cliWorkspaceName} from './workspace-names.mjs';
import {WorkspaceAdoption} from './workspace-adoption.mjs';
import {normalizeWorkspaceName,normalizePoolSize} from './workspace-state.mjs';
export {normalizeWorkspaceName,normalizePoolSize} from './workspace-state.mjs';

export class WorkspaceManager extends WorkspaceAdoption {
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

  async ensureWorkspace(name, poolSize = null, showInMenu = undefined, blockRuntimeRestart = undefined) {
    const normalizedName = normalizeWorkspaceName(name);
    const { entry } = await this.configuredWorkspace(normalizedName);
    const wanted = normalizePoolSize(poolSize, entry?.poolSize ?? 8);
    if (showInMenu !== undefined && typeof showInMenu !== 'boolean')
      throw Error('showInMenu must be a boolean');
    if (blockRuntimeRestart !== undefined && typeof blockRuntimeRestart !== 'boolean')
      throw Error('blockRuntimeRestart must be a boolean');
    if (!entry || entry.poolSize !== wanted || (showInMenu !== undefined && entry.showInMenu !== showInMenu) ||
        (blockRuntimeRestart !== undefined && entry.blockRuntimeRestart !== blockRuntimeRestart)) {
      const {config} = await this.configuredWorkspace(normalizedName);
      config.workspaces[normalizedName] = {...(entry || {}), poolSize:wanted,
        ...(showInMenu === undefined ? {} : {showInMenu}),
        ...(blockRuntimeRestart === undefined ? {} : {blockRuntimeRestart})};
      await this.saveConfig(config);
    }

    const group = await this.workspaceGroup(normalizedName);
    if (!group) return await this.createGroup(normalizedName, wanted);

    await this.reconcilePool(normalizedName, group.id, wanted);
    return await this.status(normalizedName);
  }

  async reconcilePool(name, groupId, poolSize) {
    const tabs = await this.groupTabs(groupId);
    const { idle, leased } = this.classify(name, tabs);

    // Older releases eagerly created poolSize Idle Tabs. Capacity is now lazy:
    // keep one idle seed (or the active idle tab) and expand only on demand.
    // Never compact if daemon ownership is unknown: a Session can temporarily
    // display an idle URL while still owning its tab.
    if (idle.length <= 1 && this.poolTabCount(tabs) <= poolSize) return;
    const sessions = await this.getDaemonSessions();
    if (!Array.isArray(sessions)) return;
    const occupied = new Set(sessions.flatMap(s => [s.tabId, ...(s.tabIds || [])])
      .filter(id => Number.isInteger(Number(id)) && id !== null).map(Number));
    const seed = idle.find(tab => tab.active) || idle.find(tab => !occupied.has(tab.id));
    const keep = new Set(seed ? [seed.id] : []);
    const removable = idle.filter(tab => !tab.active && !occupied.has(tab.id) && !keep.has(tab.id));
    // Do not remove leased Tabs or tabs owned by other Chrome groups. If the
    // pool was shrunk below the number of leased tabs, let releases drain it.
    const wantedIdle = leased.length >= poolSize ? 0 : 1;
    const excess = Math.max(0, idle.length - wantedIdle);
    if (excess) await this.chrome.tabs.remove(removable.slice(0, excess).map(tab => tab.id));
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
        blockRuntimeRestart: entry.blockRuntimeRestart !== false,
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
      blockRuntimeRestart: entry.blockRuntimeRestart !== false,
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
  async migrateDefaultWorkspace(activeLegacySessions = 0, profile = "default", previousProfile) {
    const oldName = previousProfile ? cliWorkspaceName(previousProfile) : profile === "default" ? "Harness" : "WebHelm", newName = cliWorkspaceName(profile);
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

  async create(name, poolSize = 8, showInMenu = undefined, blockRuntimeRestart = undefined) {
    return await this.ensureWorkspace(name, normalizePoolSize(poolSize), showInMenu, blockRuntimeRestart);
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
    if (method === "workspace.create") return await this.create(args.name, args.poolSize, args.showInMenu, args.blockRuntimeRestart);
    if (method === "workspace.configure") return await this.configure(args.name, {showInMenu:args.showInMenu, blockRuntimeRestart:args.blockRuntimeRestart});
    if (method === "workspace.ensure") return await this.ensure(args.name, args.poolSize);
    if (method === "workspace.status") return await this.status(args.name);
    if (method === "workspace.idle.status") return {origin:this.persistentIdleOrigin,dynamic:true};
    if (method === "workspace.idle.configure") return this.configureIdleOrigin(args.origin);
    if (method === "workspace.list") return await this.list();
    if (method === "workspace.migrateDefault") return await this.migrateDefaultWorkspace(Number(args.activeLegacySessions || 0), args.profile || "default",args.previousProfile);
    if (method === "workspace.acquire") return await this.acquire(args.name, args.url, args.excludedTabIds || []);
    if (method === "workspace.acquireIdentity") return await this.acquireIdentity(args.name, args.excludedTabIds || []);
    if (method === "workspace.release") return await this.release(args.name, args.tabId);
    if (method === "workspace.releaseAll") return await this.releaseAll();
    if (method === "workspace.resize") return await this.resize(args.name, args.poolSize);
    if (method === "workspace.delete") return await this.delete(args.name, Boolean(args.force));
    throw new Error(`Unknown workspace method: ${method}`);
  }
}
