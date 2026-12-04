import assert from "node:assert/strict";
import test from "node:test";

import { WorkspaceManager } from "../runtime/extension/workspace-manager.mjs";

import {fakeChrome} from './workspace-fixture.mjs';

test("webNavigation target inherits ownership from an owned source tab", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  await manager.create("Harness");
  const source = await manager.acquire("Harness", "https://news.sina.com.cn/china/");
  const target = await chrome.tabs.create({
    url: "https://news.sina.com.cn/c/target-blank.shtml",
  });

  assert.deepEqual(
    await manager.inheritNavigationTarget({
      sourceTabId: source.tabId,
      tabId: target.id,
    }),
    {
      workspace: "Harness",
      groupId: source.groupId,
      tabId: target.id,
      sourceTabId: source.tabId,
      adoptionReason: "navigation-target",
    },
  );
  assert.equal((await chrome.tabs.get(target.id)).groupId, source.groupId);
});

test("webNavigation target from an unowned source is not adopted", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  await manager.create("Harness", 5);
  const source = await chrome.tabs.create({ url: "https://example.com/" });
  const target = await chrome.tabs.create({ url: "https://example.com/child" });

  assert.equal(
    await manager.inheritNavigationTarget({
      sourceTabId: source.id,
      tabId: target.id,
    }),
    null,
  );
  assert.equal((await chrome.tabs.get(target.id)).groupId, -1);
});

test("child tab inherits workspace group and consumes an idle pool slot", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  const state = await manager.create("Harness", 5);
  const leased = await manager.acquire("Harness", "https://teams.cloud.microsoft/");
  const child = await chrome.tabs.create({
    url: "chrome-extension://teammate/main.html",
    active: false,
    openerTabId: leased.tabId,
  });

  const inherited = await manager.inheritWorkspaceForCreatedTab(child);
  assert.deepEqual(inherited, {
    workspace: "Harness",
    groupId: state.groupId,
    tabId: child.id,
    inheritedFromTabId: leased.tabId,
    workspaceAncestorTabId: leased.tabId,
  });

  const after = await manager.status("Harness");
  assert.equal(after.tabIds.length, 2);
  assert.ok(after.tabIds.includes(child.id));
  assert.equal(after.idleTabIds.length, 0);
  assert.equal(after.leasedTabIds.length, 2);
});


test("ordinary web child tab inherits workspace from its opener", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  const state = await manager.create("Harness", 5);
  const leased = await manager.acquire("Harness", "chrome-extension://teammate/main.html");
  const teams = await chrome.tabs.create({
    url: "https://teams.cloud.microsoft/",
    openerTabId: leased.tabId,
  });

  assert.deepEqual(await manager.inheritWorkspaceForCreatedTab(teams), {
    workspace: "Harness",
    groupId: state.groupId,
    tabId: teams.id,
    inheritedFromTabId: leased.tabId,
    workspaceAncestorTabId: leased.tabId,
  });
  const after = await manager.status("Harness");
  assert.ok(after.tabIds.includes(teams.id));
});

test("grandchild inherits workspace through opener ancestry", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  const state = await manager.create("Harness", 5);
  const root = await manager.acquire("Harness", "https://example.com/root");
  const child = await chrome.tabs.create({
    url: "https://example.com/child",
    openerTabId: root.tabId,
  });
  const grandchild = await chrome.tabs.create({
    url: "https://example.com/grandchild",
    openerTabId: child.id,
  });

  const inherited = await manager.inheritWorkspaceForCreatedTab(grandchild);
  assert.deepEqual(inherited, {
    workspace: "Harness",
    groupId: state.groupId,
    tabId: grandchild.id,
    inheritedFromTabId: child.id,
    workspaceAncestorTabId: root.tabId,
  });
  const after = await manager.status("Harness");
  assert.ok(after.tabIds.includes(grandchild.id));
});

test("tab opened outside a workspace is not adopted", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  await manager.create("Harness", 5);
  const outside = await chrome.tabs.create({ url: "https://example.com/" });
  const child = await chrome.tabs.create({
    url: "chrome-extension://teammate/setup.html",
    openerTabId: outside.id,
  });

  assert.equal(await manager.inheritWorkspaceForCreatedTab(child), null);
  assert.equal(child.groupId, -1);
});


test("extension page opened from chrome://extensions is adopted into the unique workspace", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  const state = await manager.create("Harness", 5);
  const extensions = await chrome.tabs.create({
    url: "chrome://extensions/",
    active: true,
  });
  const setup = await chrome.tabs.create({
    url: "chrome-extension://teammate/setup.html",
    active: true,
    openerTabId: extensions.id,
  });

  assert.deepEqual(await manager.inheritWorkspaceForCreatedTab(setup), {
    workspace: "Harness",
    groupId: state.groupId,
    tabId: setup.id,
    inheritedFromTabId: extensions.id,
    workspaceAncestorTabId: extensions.id,
    adoptionReason: "extension-management-opener",
  });
});

test("extension page without opener uses recent chrome://extensions activation", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  const state = await manager.create("Harness", 5);
  const extensions = await chrome.tabs.create({
    url: "chrome://extensions/",
    active: true,
    windowId: 7,
  });
  await manager.noteActivatedTab({ tabId: extensions.id, windowId: 7 }, Date.now());

  const setup = await chrome.tabs.create({
    url: "chrome-extension://teammate/setup.html",
    active: true,
    windowId: 7,
  });
  assert.deepEqual(await manager.inheritWorkspaceForCreatedTab(setup), {
    workspace: "Harness",
    groupId: state.groupId,
    tabId: setup.id,
    inheritedFromTabId: null,
    workspaceAncestorTabId: null,
    adoptionReason: "recent-extension-management",
  });
});

test("extension page without install context is not adopted", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  await manager.create("Harness", 5);
  const setup = await chrome.tabs.create({
    url: "chrome-extension://teammate/setup.html",
    active: true,
  });

  assert.equal(await manager.inheritWorkspaceForCreatedTab(setup), null);
  assert.equal(setup.groupId, -1);
});

test("extension install fallback fails closed when multiple workspaces are configured", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  await manager.create("Harness", 5);
  await manager.create("Research", 5);
  const extensions = await chrome.tabs.create({
    url: "chrome://extensions/",
    active: true,
  });
  const setup = await chrome.tabs.create({
    url: "chrome-extension://teammate/setup.html",
    active: true,
    openerTabId: extensions.id,
  });

  assert.equal(await manager.inheritWorkspaceForCreatedTab(setup), null);
  assert.equal(setup.groupId, -1);
});
