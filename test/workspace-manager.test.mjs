import assert from "node:assert/strict";
import test from "node:test";

import { WorkspaceManager } from "../runtime/extension/workspace-manager.mjs";

import {fakeChrome} from './workspace-fixture.mjs';

test("pool size is a maximum and acquire grows the pool lazily", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  const state = await manager.create("MDB", 4);
  assert.equal(state.poolSize, 4);
  assert.equal(state.tabIds.length, 1);
  assert.equal(state.idleTabIds.length, 1);
  assert.equal(state.leasedTabIds.length, 0);

  const leased = await manager.acquire("MDB", "https://example.com/");
  assert.ok(state.tabIds.includes(leased.tabId));

  const active = await manager.status("MDB");
  assert.equal(active.tabIds.length, 1);
  assert.equal(active.idleTabIds.length, 0);
  assert.equal(active.leasedTabIds.length, 1);

  await manager.release("MDB", leased.tabId);
  const released = await manager.status("MDB");
  assert.equal(released.tabIds.length, 1);
  assert.equal(released.idleTabIds.length, 1);

  const second = await manager.acquire("MDB", "https://example.com/second");
  assert.equal(second.tabId, leased.tabId);
  const grown = await manager.acquire("MDB", "https://example.com/third");
  assert.notEqual(grown.tabId, leased.tabId);
  assert.equal((await manager.status("MDB")).tabIds.length, 2);
});

test("acquireIdentity exposes tabId through controlled lease page", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  await manager.create("Harness", 2);
  const leased = await manager.acquireIdentity("Harness");

  assert.equal(leased.identityTitle, `__WEBHELM_TAB_${leased.tabId}__`);
  assert.match(leased.identityUrl, /helm\.html\?/);
  assert.match(leased.identityUrl, /role=lease/);
  assert.match(leased.identityUrl, new RegExp(`tabId=${leased.tabId}(?:&|$)`));

  const state = await manager.status("Harness");
  assert.deepEqual(state.leasedTabIds, [leased.tabId]);
});

test("multiple workspaces have independent exact pool sizes", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  const alpha = await manager.create("Alpha", 2);
  const beta = await manager.create("Beta", 3);

  assert.equal(alpha.tabIds.length, 1);
  assert.equal(beta.tabIds.length, 1);
  assert.notEqual(alpha.groupId, beta.groupId);

  const resized = await manager.resize("Beta", 1);
  assert.equal(resized.poolSize, 1);
  assert.equal(resized.tabIds.length, 1);
});

test("create is idempotent and resizes an existing workspace", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  const initial = await manager.create("Relay", 3);
  const same = await manager.create("Relay", 3);
  const resized = await manager.create("Relay", 6);

  assert.equal(initial.groupId, same.groupId);
  assert.equal(resized.groupId, initial.groupId);
  assert.equal(resized.poolSize, 6);
  assert.equal(resized.maxCapacity, 6);
});

test("showInMenu is persisted, defaults visible and never changes active tab ownership", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);
  const original = await manager.create("WeChat", 3, false);
  assert.equal(original.showInMenu, false);
  assert.equal((await manager.list()).workspaces[0].showInMenu, false);
  const lease = await manager.acquire("WeChat", "https://example.com/");
  const before = await manager.status("WeChat");
  assert.equal(before.leased, 1);
  await manager.ensure("WeChat");
  await manager.resize("WeChat", 4);
  await manager.create("WeChat", 4); // no visibility option must preserve existing choice
  const restarted = new WorkspaceManager(chrome);
  await restarted.restoreConfiguredWorkspaces();
  assert.equal((await restarted.status("WeChat")).showInMenu, false);
  const revealed = await restarted.rpc({method:"workspace.configure",args:{name:"WeChat",showInMenu:true}});
  assert.equal(revealed.showInMenu, true);
  assert.equal(revealed.groupId, original.groupId);
  assert.deepEqual(revealed.leasedTabIds,[lease.tabId]);
  assert.equal((await restarted.list()).workspaces[0].showInMenu,true);
  const hidden = await restarted.configure("WeChat",{showInMenu:false});
  assert.equal(hidden.showInMenu,false);
  assert.deepEqual(hidden.leasedTabIds,[lease.tabId]);
  const visibleByDefault=await restarted.create("Relay",2);
  assert.equal(visibleByDefault.showInMenu,true);
});

test("showInMenu rejects invalid values or missing workspaces without changing configuration",async()=>{
  const chrome=fakeChrome();
  const manager=new WorkspaceManager(chrome);
  await manager.create("WeChat",3);
  for(const invalid of [null,0,'false',{},[]]){
    await assert.rejects(manager.configure("WeChat",{showInMenu:invalid}),/must be a boolean/);
    await assert.rejects(manager.create("WeChat",3,invalid),/must be a boolean/);
  }
  await assert.rejects(manager.configure("No Such Group",{showInMenu:false}),/does not exist/);
  assert.equal((await manager.status("WeChat")).showInMenu,true);
});

test("restart policy is independent, persisted and explicitly opted in", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);
  const standard = await manager.create("Standard", 1, false);
  assert.equal(standard.blockRuntimeRestart, true);
  const service = await manager.rpc({method:"workspace.create",args:{name:"Service",poolSize:1,blockRuntimeRestart:false}});
  assert.equal(service.showInMenu,true);
  assert.equal(service.blockRuntimeRestart,false);
  const lease = await manager.acquire("Service","https://example.com/");
  await manager.ensure("Service");
  await manager.resize("Service",2);
  const restarted = new WorkspaceManager(chrome);
  await restarted.restoreConfiguredWorkspaces();
  assert.equal((await restarted.status("Service")).blockRuntimeRestart,false);
  assert.deepEqual((await restarted.status("Service")).leasedTabIds,[lease.tabId]);
  assert.equal((await restarted.configure("Service",{showInMenu:false})).blockRuntimeRestart,false);
  assert.equal((await restarted.configure("Service",{blockRuntimeRestart:true})).showInMenu,false);
  assert.equal((await restarted.status("Service")).blockRuntimeRestart,true);
  for (const invalid of [null,0,"false",{}]) {
    await assert.rejects(restarted.configure("Service",{blockRuntimeRestart:invalid}),/must be a boolean/);
    await assert.rejects(restarted.create("Service",2,undefined,invalid),/must be a boolean/);
  }
});

test("delete rejects leased tabs unless forced and removes persisted workspace", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  await manager.create("Relay");
  const leased = await manager.acquire("Relay", "https://example.com/");
  await assert.rejects(
    () => manager.delete("Relay"),
    /has 1 leased tabs/,
  );

  const deleted = await manager.delete("Relay", true);
  assert.deepEqual(deleted, { name: "Relay", deleted: true });
  assert.equal((await manager.status("Relay")).initialized, false);
  assert.equal((await manager.list()).workspaces.length, 0);
  await assert.rejects(
    () => chrome.tabs.get(leased.tabId),
    /Unknown tab/,
  );
});

test("Chrome group deletion removes the persisted workspace", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  const workspace = await manager.create("Relay", 3);
  await chrome.tabs.remove(workspace.tabIds);
  chrome.__dropEmptyGroups();

  assert.deepEqual(
    await manager.removeDeletedGroup({ id: workspace.groupId, title: "Relay" }),
    { name: "Relay", deleted: true },
  );
  assert.equal((await manager.status("Relay")).initialized, false);
  assert.equal((await manager.list()).workspaces.length, 0);
});

test("Chrome group move does not remove persisted workspace", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  const workspace = await manager.create("Relay", 3);
  chrome.__moveGroup(workspace.groupId, 777);

  assert.equal(
    await manager.removeDeletedGroup({ id: workspace.groupId, title: "Relay" }),
    null,
  );
  assert.equal((await manager.status("Relay")).initialized, true);
});

test("workspace identity survives groupId changes via unique group title", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  const before = await manager.create("Research", 2);
  chrome.__moveGroup(before.groupId, 777);

  const after = await manager.status("Research");
  assert.equal(after.initialized, true);
  assert.equal(after.groupId, 777);
  assert.equal(after.tabIds.length, 1);
});

test("duplicate workspace titles fail closed", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  await manager.create("Research", 2);
  chrome.__duplicateGroupTitle("Research");

  await assert.rejects(
    () => manager.status("Research"),
    /ambiguous/,
  );
});



test("workspace can lease a chrome-extension page inside the existing group", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  const state = await manager.create("Harness", 5);
  const leased = await manager.acquire(
    "Harness",
    "chrome-extension://teammate/main.html",
  );

  assert.equal(leased.groupId, state.groupId);
  const after = await manager.status("Harness");
  assert.equal(after.tabIds.length, 1);
  assert.ok(after.tabs.some((tab) => tab.url === "chrome-extension://teammate/main.html"));
});

test("delayed native grouping ejects an unowned user tab", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  const workspace = await manager.create("Harness", 5);
  const userTab = await chrome.tabs.create({ url: "chrome://newtab/", active: true });

  chrome.__setTab(userTab.id, { groupId: workspace.groupId });
  const result = await manager.reconcileCreatedTab(userTab.id);

  assert.equal(result.releasedUnexpected, true);
  assert.equal((await chrome.tabs.get(userTab.id)).groupId, -1);
});

test("acquire keeps a newly-created owned tab grouped during reconciliation race", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  await manager.create("Harness", 2);
  await manager.acquire("Harness", "https://example.com/first");

  const originalGroup = chrome.tabs.group.bind(chrome.tabs);
  chrome.tabs.group = async (options) => {
    const groupId = await originalGroup(options);
    const tabId = options.tabIds?.[0];
    if (Number.isInteger(options.groupId) && Number.isInteger(tabId)) {
      const before = await chrome.tabs.get(tabId);
      chrome.__setTab(tabId, { url: "about:blank" });
      await manager.reconcileCreatedTab(tabId);
      chrome.__setTab(tabId, { url: before.url });
    }
    return groupId;
  };

  const leased = await manager.acquire("Harness", "https://example.com/second");
  const state = await manager.status("Harness");

  assert.equal((await chrome.tabs.get(leased.tabId)).groupId, state.groupId);
  assert.ok(state.tabIds.includes(leased.tabId));
});

test("closing a workspace tab does not eagerly recreate it", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  await manager.create("Harness");
  const leased = await manager.acquire("Harness", "https://example.com/");
  await chrome.tabs.remove(leased.tabId);

  const afterClose = await manager.status("Harness");
  assert.equal(afterClose.physicalTabs, 0);
  assert.equal(afterClose.leased, 0);

  const replacement = await manager.acquire("Harness", "https://example.com/replacement");
  assert.equal((await manager.status("Harness")).physicalTabs, 1);
  assert.equal(replacement.url, "https://example.com/replacement");
});

test("Chrome-created unrelated tab is removed from a configured workspace group", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  const state = await manager.create("Harness", 5);
  const unrelated = await chrome.tabs.create({ url: "chrome://newtab/" });
  await chrome.tabs.group({ groupId: state.groupId, tabIds: [unrelated.id] });
  const grouped = await chrome.tabs.get(unrelated.id);

  assert.deepEqual(await manager.inheritWorkspaceForCreatedTab(grouped), {
    workspace: "Harness",
    groupId: state.groupId,
    tabId: unrelated.id,
    releasedUnexpected: true,
  });
  assert.equal((await chrome.tabs.get(unrelated.id)).groupId, -1);
});

test("inactive tabs are not reclaimed by the Extension and explicit release returns idle", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);
  await manager.create("Harness");
  const leased = await manager.acquireIdentity("Harness");
  chrome.__setTab(leased.tabId, { lastAccessed: 1, active: false });
  assert.equal(typeof manager.reclaimStaleTabs, "undefined");
  assert.equal((await manager.status("Harness")).leased, 1);
  assert.equal(leased.idleUrl, chrome.runtime.getURL(`helm.html?workspace=Harness&role=idle`));
  await manager.release("Harness", leased.tabId);
  assert.equal((await manager.status("Harness")).idle, 1);
});

test("acquire exhausts at max capacity and reports allocatable slots", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  await manager.create("Harness", 2);
  const first = await manager.acquire("Harness", "https://example.com/one");
  const second = await manager.acquire("Harness", "https://example.com/two");
  const full = await manager.status("Harness");
  assert.equal(full.physicalTabs, 2);
  assert.equal(full.idle, 0);
  assert.equal(full.leased, 2);
  assert.equal(full.maxCapacity - full.leased, 0);
  assert.notEqual(first.tabId, second.tabId);
  await assert.rejects(
    () => manager.acquire("Harness", "https://example.com/three"),
    /pool is exhausted at size 2/,
  );
});

test("restoreConfiguredWorkspaces recreates missing groups from config", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  await manager.create("Harness", 5);
  await manager.create("Tutor", 3);

  const harnessBefore = await manager.status("Harness");
  const tutorBefore = await manager.status("Tutor");
  await chrome.tabs.remove(harnessBefore.tabIds);
  await chrome.tabs.remove(tutorBefore.tabIds);

  // Simulate Chrome dropping empty tab groups after an extension reload.
  chrome.__dropEmptyGroups?.();

  const restored = await manager.restoreConfiguredWorkspaces();
  assert.equal(restored.workspaces.length, 2);

  const harness = await manager.status("Harness");
  const tutor = await manager.status("Tutor");
  assert.equal(harness.initialized, true);
  assert.equal(tutor.initialized, true);
  assert.equal(harness.idle, 1);
  assert.equal(tutor.idle, 1);
});

test("releaseAll releases every leased tab across workspaces", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  await manager.create("Harness");
  await manager.create("Research");
  const a1 = await manager.acquire("Harness", "https://example.com/a1");
  const a2 = await manager.acquire("Harness", "https://example.com/a2");
  const b1 = await manager.acquire("Research", "https://example.com/b1");

  const result = await manager.releaseAll();
  assert.equal(result.releasedCount, 3);
  assert.deepEqual(
    new Set(result.released.map((item) => item.tabId)),
    new Set([a1.tabId, a2.tabId, b1.tabId]),
  );

  const harness = await manager.status("Harness");
  const research = await manager.status("Research");
  assert.equal(harness.leased, 0);
  assert.equal(research.leased, 0);
  assert.equal(harness.idle, 2);
  assert.equal(research.idle, 1);
});

test("workspace still rejects unsupported URL schemes", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);

  await manager.create("Harness", 2);
  await assert.rejects(
    () => manager.acquire("Harness", "file:///tmp/test.html"),
    /http\(s\) or chrome-extension/,
  );
});

test("restoring and ensuring a workspace never collapses a user's selected group", async () => {
  const chrome=fakeChrome(), manager=new WorkspaceManager(chrome);
  const created=await manager.create("WebHelm", 2);
  await chrome.tabGroups.update(created.groupId,{collapsed:false});
  await chrome.tabs.update(created.tabIds[0],{active:true});
  await new WorkspaceManager(chrome).restoreConfiguredWorkspaces();
  const state=await manager.ensure("WebHelm");
  assert.equal(state.collapsed,false);
  assert.equal((await chrome.tabs.get(created.tabIds[0])).active,true);
});


test("restored legacy eight-tab pool compacts to one idle seed without reducing capacity",async()=>{
 const chrome=fakeChrome(),manager=new WorkspaceManager(chrome);
 const outside=await chrome.tabs.create({url:'https://example.com/user-tab',active:true});
 const state=await manager.create('WebHelm',8);
 const preserved=state.tabIds[0];
 await chrome.tabs.update(preserved,{active:true});
 for(let i=1;i<8;i++){
  const tab=await chrome.tabs.create({url:manager.idleUrl('WebHelm'),active:false});
  await chrome.tabs.group({groupId:state.groupId,tabIds:[tab.id]});
 }
 assert.equal((await manager.status('WebHelm')).idle,8);
 manager.setOwnershipProvider(async()=>[]);
 await manager.restoreConfiguredWorkspaces();
 const result=await manager.status('WebHelm');
 assert.equal(result.poolSize,8);
 assert.deepEqual(result.tabIds,[preserved]);
 assert.equal(result.idle,1);
 assert.equal((await chrome.tabs.get(outside.id)).url,'https://example.com/user-tab');
 const first=await manager.acquireIdentity('WebHelm');
 const second=await manager.acquireIdentity('WebHelm');
 assert.notEqual(first.tabId,second.tabId,'lazy pool expands for concurrent work');
});

test("legacy idle compaction fails closed if daemon ownership is unknown and preserves leased tabs",async()=>{
 const chrome=fakeChrome(),manager=new WorkspaceManager(chrome);
 const state=await manager.create('WebHelm',8);
 const leased=await manager.acquireIdentity('WebHelm');
 const leasedId=leased.tabId;
 const old=[];
 for(let i=0;i<4;i++){
  const tab=await chrome.tabs.create({url:manager.idleUrl('WebHelm'),active:false});
  await chrome.tabs.group({groupId:state.groupId,tabIds:[tab.id]});old.push(tab.id);
 }
 const before=await manager.status('WebHelm');
 assert.equal(before.idle,4);
 await manager.ensureWorkspace('WebHelm');
 assert.equal((await manager.status('WebHelm')).idle,4,'unknown ownership must not close tabs');
 manager.setOwnershipProvider(async()=>[{tabId:old[0],tabIds:[]}]);
 await manager.ensureWorkspace('WebHelm');
 const after=await manager.status('WebHelm');
 assert.ok(after.tabIds.includes(leasedId));
 assert.ok(after.tabIds.includes(old[0]),'Session-owned idle identity is retained');
 assert.equal(after.leased,1);
 assert.equal(after.idle,2,'one seed and one occupied idle tab remain');
});
