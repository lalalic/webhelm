import {WorkspaceState,normalizeWorkspaceName,EXTENSION_MANAGEMENT_RECENCY_MS} from './workspace-state.mjs';

export class WorkspaceAdoption extends WorkspaceState {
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

}
