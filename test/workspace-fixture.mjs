export function fakeChrome() {
  let nextTabId = 1;
  let nextGroupId = 100;
  const tabs = new Map();
  const groups = new Map();
  const storage = {};
  let nextCreateIndex = null;

  const clone = (value) =>
    value === undefined ? undefined : JSON.parse(JSON.stringify(value));

  const api = {
    runtime: {
      getURL(path) {
        return `chrome-extension://test-extension/${path}`;
      },
    },
    storage: {
      local: {
        async get(key) {
          return { [key]: clone(storage[key]) };
        },
        async set(values) {
          Object.assign(storage, clone(values));
        },
      },
      session: {
        async get(key) { return { [key]: clone(storage[key]) }; },
        async set(values) { Object.assign(storage, clone(values)); },
      },
    },
    tabs: {
      async query(query = {}) {
        let values = [...tabs.values()];
        if (Number.isInteger(query.groupId)) {
          values = values.filter((tab) => tab.groupId === query.groupId);
        }
        if (Number.isInteger(query.windowId)) values = values.filter(tab => tab.windowId === query.windowId);
        return values.sort((a,b) => a.index-b.index).map(clone);
      },
      async get(tabId) {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`Unknown tab ${tabId}`);
        return clone(tab);
      },
      async create(options) {
        const windowId = Number.isInteger(options.windowId) ? options.windowId : 1;
        const windowTabs = [...tabs.values()].filter(t => t.windowId === windowId);
        const index = nextCreateIndex === null ? windowTabs.length : nextCreateIndex;
        nextCreateIndex = null;
        if (index < windowTabs.filter(t => t.pinned).length || index > windowTabs.length)
          throw Error("Invalid tab insertion index");
        for (const existing of windowTabs) if (existing.index >= index) existing.index++;
        const tab = {
          id: nextTabId++,
          groupId: -1,
          windowId,
          pinned: Boolean(options.pinned),
          index,
          title: "Browser Workspace",
          url: options.url || "about:blank",
          active: Boolean(options.active),
          ...(Number.isInteger(options.openerTabId) ? { openerTabId: options.openerTabId } : {}),
        };
        tabs.set(tab.id, tab);
        return clone(tab);
      },
      __insertNextAt(index) {
        nextCreateIndex = index;
      },
      async group(options) {
        const groupId = Number.isInteger(options.groupId)
          ? options.groupId
          : nextGroupId++;
        if (!groups.has(groupId)) {
          groups.set(groupId, {
            id: groupId,
            title: "",
            collapsed: false,
          });
        }
        for (const tabId of options.tabIds || []) {
          tabs.get(tabId).groupId = groupId;
        }
        return groupId;
      },
      async ungroup(tabIds) {
        for (const tabId of Array.isArray(tabIds) ? tabIds : [tabIds]) {
          const tab = tabs.get(tabId);
          if (tab) tab.groupId = -1;
        }
      },
      async update(tabId, options) {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`Unknown tab ${tabId}`);
        if (options.url !== undefined) tab.url = options.url;
        if (options.active !== undefined) tab.active = Boolean(options.active);
        return clone(tab);
      },
      async remove(tabIds) {
        for (const tabId of Array.isArray(tabIds) ? tabIds : [tabIds]) {
          tabs.delete(tabId);
        }
      },
    },
    tabGroups: {
      async query() {
        return [...groups.values()].map(clone);
      },
      async move(groupId, options) {
        const grouped = [...tabs.values()].filter(t => t.groupId === groupId).sort((a,b)=>a.index-b.index);
        if (!grouped.length) throw Error('Unknown group');
        const windowId = grouped[0].windowId;
        const inWindow = [...tabs.values()].filter(t => t.windowId === windowId).sort((a,b)=>a.index-b.index);
        const other = inWindow.filter(t => t.groupId !== groupId);
        const firstUnpinned = other.filter(t => t.pinned).length;
        const index = options.index === -1 ? other.length : options.index;
        if (index < firstUnpinned) throw Error('Pinned tabs must precede groups');
        other.splice(index,0,...grouped);
        other.forEach((tab,index)=>{tab.index=index});
        return clone(groups.get(groupId));
      },
      async update(groupId, options) {
        const group = groups.get(groupId) || {
          id: groupId,
          title: "",
          collapsed: false,
        };
        Object.assign(group, options);
        groups.set(groupId, group);
        return clone(group);
      },
    },
    __dropEmptyGroups() {
      for (const groupId of [...groups.keys()]) {
        if (![...tabs.values()].some((tab) => tab.groupId === groupId)) {
          groups.delete(groupId);
        }
      }
    },
    __moveGroup(oldGroupId, newGroupId) {
      const group = groups.get(oldGroupId);
      if (!group) throw new Error("group missing");
      groups.delete(oldGroupId);
      groups.set(newGroupId, { ...group, id: newGroupId });
      for (const tab of tabs.values()) {
        if (tab.groupId === oldGroupId) tab.groupId = newGroupId;
      }
    },
    __duplicateGroupTitle(title) {
      groups.set(nextGroupId++, {
        id: nextGroupId,
        title,
        collapsed: true,
      });
    },
    __setTab(tabId, patch) {
      const tab = tabs.get(tabId);
      if (!tab) throw new Error("Unknown tab " + tabId);
      Object.assign(tab, clone(patch));
    },
  };

  return api;
}
