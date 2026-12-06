import assert from "node:assert/strict";
import test from "node:test";

import { WorkspaceManager } from "../runtime/extension/workspace-manager.mjs";

import {fakeChrome} from './workspace-fixture.mjs';

test("default Harness migration renames only an idle legacy group and keeps tab identity", async()=>{
  const chrome=fakeChrome(),manager=new WorkspaceManager(chrome);
  const before=await manager.create("Harness",4);
  await manager.create("Custom",2);
  const originalId=before.tabIds[0];
  const migrated=await manager.migrateDefaultWorkspace();
  assert.deepEqual(migrated,{name:"WebHelm",migrated:true,migratedTabs:1});
  const current=await manager.status("WebHelm");
  assert.equal(current.initialized,true);
  assert.equal(current.groupId,before.groupId);
  assert.deepEqual(current.tabIds,[originalId]);
  assert.match(current.tabs[0].url,/helm\.html\?workspace=WebHelm&role=idle/);
  assert.equal((await manager.status("Harness")).initialized,false);
  assert.equal((await manager.status("Custom")).initialized,true);
  const leased=await manager.acquireIdentity("WebHelm");
  assert.match(leased.identityUrl,/helm\.html\?workspace=WebHelm&role=lease/);
  await manager.release("WebHelm",leased.tabId);
  const released=await chrome.tabs.get(originalId);
  assert.match(released.url,/helm\.html\?workspace=WebHelm&role=idle/);
});

test("default migration defers on live leases and on session count", async()=>{
  const chrome=fakeChrome(),manager=new WorkspaceManager(chrome);
  await manager.create("Harness",3);
  assert.deepEqual(await manager.migrateDefaultWorkspace(1),{name:"Harness",deferred:"active-sessions"});
  const lease=await manager.acquireIdentity("Harness");
  assert.deepEqual(await manager.migrateDefaultWorkspace(),{name:"Harness",deferred:"leased-tabs"});
  assert.equal((await manager.status("Harness")).initialized,true);
  await manager.release("Harness",lease.tabId);
  const result=await manager.migrateDefaultWorkspace();
  assert.equal(result.migrated,true);
  assert.equal((await manager.status("WebHelm")).initialized,true);
});

test("migration never overwrites an existing custom WebHelm group",async()=>{
  const chrome=fakeChrome(),manager=new WorkspaceManager(chrome);
  await manager.create("Harness",4);
  const webhelm=await manager.create("WebHelm",3);
  const result=await manager.migrateDefaultWorkspace();
  assert.equal(result.legacyPreserved,true);
  assert.equal((await manager.status("Harness")).initialized,true);
  assert.equal((await manager.status("WebHelm")).groupId,webhelm.groupId);
});

test("legacy extension URL remains managed and releasable during migration",async()=>{
  const chrome=fakeChrome(),manager=new WorkspaceManager(chrome);
  const group=await manager.create("Harness",3);
  const id=group.tabIds[0];
  await chrome.tabs.update(id,{url:chrome.runtime.getURL("workspace.html?workspace=Harness&role=idle")});
  assert.equal((await manager.status("Harness")).idle,1);
  const lease=await manager.acquireIdentity("Harness");
  await manager.release("Harness",lease.tabId);
  assert.equal((await manager.status("Harness")).idle,1);
});

test('independent leased tab IDs return to identical idle URLs without losing ownership', async()=>{
  const chrome=fakeChrome(),manager=new WorkspaceManager(chrome);
  await manager.create('WebHelm');
  const a=await manager.acquireIdentity('WebHelm');
  const b=await manager.acquireIdentity('WebHelm');
  assert.notEqual(a.tabId,b.tabId);
  assert.notEqual(a.identityUrl,b.identityUrl);
  assert.equal(a.idleUrl,b.idleUrl);
  assert.equal(a.idleUrl,chrome.runtime.getURL('helm.html?workspace=WebHelm&role=idle'));
  assert.match(a.identityUrl,new RegExp('tabId='+a.tabId+'(?:&|$)'));
  assert.match(b.identityUrl,new RegExp('tabId='+b.tabId+'(?:&|$)'));
  await manager.release('WebHelm',a.tabId);
  await manager.release('WebHelm',b.tabId);
  const state=await manager.status('WebHelm');
  assert.equal(state.leased,0);
  assert.equal(state.idle,2);
});

test("every new WebHelm or custom group is leftmost after pinned tabs even when Chrome inserts its tab in the middle", async () => {
  const chrome = fakeChrome();
  const pinned = await chrome.tabs.create({url:"https://pinned.test",pinned:true});
  const other = await chrome.tabs.create({url:"https://other.test"});
  const custom = await chrome.tabs.create({url:"https://custom.test"});
  const manager = new WorkspaceManager(chrome);
  chrome.tabs.__insertNextAt(2);
  const created = await manager.create("WebHelm",3);
  const [tab] = await chrome.tabs.query({groupId:created.groupId});
  assert.equal(tab.index,1);
  assert.deepEqual((await chrome.tabs.query({windowId:1})).map(t=>t.id),
    [pinned.id, tab.id, other.id, custom.id]);
  assert.equal((await manager.status("WebHelm")).collapsed,true);

  chrome.tabs.__insertNextAt(3);
  const extra = await manager.create("Custom",2);
  assert.deepEqual((await chrome.tabs.query({windowId:1})).map(t=>t.id),
    [pinned.id, extra.tabIds[0], tab.id, other.id, custom.id]);
});

test("Session acquisition and restoration preserve the user's manually reordered groups", async () => {
  const chrome=fakeChrome(),manager=new WorkspaceManager(chrome);
  await chrome.tabs.create({url:"https://before.test"});
  const group=await manager.create("WebHelm",3);
  const groupTab=group.tabIds[0];
  await chrome.tabGroups.move(group.groupId,{index:0});
  assert.equal((await chrome.tabs.get(groupTab)).index,0);
  await manager.ensureWorkspace("WebHelm");
  const lease=await manager.acquireIdentity("WebHelm");
  await manager.release("WebHelm",lease.tabId);
  assert.equal((await chrome.tabs.get(groupTab)).index,0);
  await manager.restoreConfiguredWorkspaces();
  assert.equal((await chrome.tabs.get(groupTab)).index,0);
});

test("custom group creation goes leftmost while restore preserves group ordering", async () => {
  const chrome=fakeChrome(),manager=new WorkspaceManager(chrome);
  const a=await manager.create("WebHelm");
  const b=await manager.create("Custom");
  assert.equal((await chrome.tabs.get(a.tabIds[0])).index,1);
  assert.equal((await chrome.tabs.get(b.tabIds[0])).index,0);
  await chrome.tabGroups.move(a.groupId,{index:0});
  await manager.restoreConfiguredWorkspaces();
  assert.equal((await chrome.tabs.get(a.tabIds[0])).index,0);
  assert.equal((await chrome.tabs.get(b.tabIds[0])).index,1);
});

test("legacy Harness migration preserves its manually selected group position", async () => {
  const chrome=fakeChrome(),manager=new WorkspaceManager(chrome);
  await chrome.tabs.create({url:"https://existing.test"});
  const harness=await manager.create("Harness");
  assert.equal((await chrome.tabs.get(harness.tabIds[0])).index,0);
  await chrome.tabGroups.move(harness.groupId,{index:1});
  const migrated=await manager.migrateDefaultWorkspace();
  assert.equal(migrated.migrated,true);
  assert.equal((await chrome.tabs.get(harness.tabIds[0])).index,1);
  assert.equal((await manager.status("WebHelm")).groupId,harness.groupId);
});

test('agent lease never creates an unknown or missing app Workspace', async()=>{
  const chrome=fakeChrome(),manager=new WorkspaceManager(chrome);
  const before=(await manager.list()).workspaces;
  assert.deepEqual(before,[]);
  await assert.rejects(()=>manager.acquireIdentity('VlogMusic'),/does not exist/);
  await assert.rejects(()=>manager.acquire('VlogMusic','https://example.com'),/does not exist/);
  assert.deepEqual((await manager.list()).workspaces,[]);
  await manager.create('Neo',4);
  await assert.rejects(()=>manager.acquireIdentity('VlogMusic'),/does not exist/);
  const lease=await manager.acquireIdentity('Neo');
  assert.equal(lease.workspace,'Neo');
  await manager.release('Neo',lease.tabId);
});

test('orphan blank leases recover in place after grace and active daemon tabs are excluded', async () => {
  const chrome=fakeChrome();
  let now=1_000;
  const manager=new WorkspaceManager(chrome,{now:()=>now,orphanGraceMs:60_000});
  const workspace=await manager.create('WebHelm',4);
  const active=await manager.acquireIdentity('WebHelm');
  await chrome.tabs.update(active.tabId,{url:'about:blank'});
  const orphan=await chrome.tabs.create({url:'about:blank',active:false});
  await chrome.tabs.group({groupId:workspace.groupId,tabIds:[orphan.id]});
  manager.setOwnershipProvider(async()=>[{session_id:'active',workspace:'WebHelm',tabId:null,tabIds:[active.tabId]}]);

  await manager.workspaceLock('WebHelm').run(()=>manager.recoverOrphanedLeases('WebHelm'));
  now+=60_001;
  const restartedManager=new WorkspaceManager(chrome,{now:()=>now,orphanGraceMs:60_000});
  restartedManager.setOwnershipProvider(async()=>[{session_id:'active',workspace:'WebHelm',tabId:null,tabIds:[active.tabId]}]);
  const recovered=await restartedManager.recoverConfiguredOrphans();
  assert.deepEqual(recovered,[{workspace:'WebHelm',tabId:orphan.id,recovered:true}]);
  assert.equal((await chrome.tabs.get(orphan.id)).url,chrome.runtime.getURL('helm.html?workspace=WebHelm&role=idle'));
  assert.equal((await chrome.tabs.get(active.tabId)).url,'about:blank');
  const state=await manager.status('WebHelm');
  assert.ok(state.tabIds.includes(orphan.id));
  assert.ok(state.tabIds.includes(active.tabId));
  assert.equal(state.physicalTabs,2,'recovery preserves both tab identities without replacement');
});

test('concurrent workspace acquisitions remain serialized while recovering', async()=>{
  const chrome=fakeChrome(),manager=new WorkspaceManager(chrome);
  await manager.create('WebHelm',4);
  const [first,second]=await Promise.all([
    manager.acquireIdentity('WebHelm'),manager.acquireIdentity('WebHelm'),
  ]);
  assert.notEqual(first.tabId,second.tabId);
  assert.equal((await manager.status('WebHelm')).leased,2);
});

test('orphan recovery refuses to touch tabs while daemon ownership is unavailable', async()=>{
  const chrome=fakeChrome(),manager=new WorkspaceManager(chrome,{orphanGraceMs:0});
  const workspace=await manager.create('WebHelm',4);
  const blank=await chrome.tabs.create({url:'about:blank',active:false});
  await chrome.tabs.group({groupId:workspace.groupId,tabIds:[blank.id]});
  manager.setOwnershipProvider(async()=>null);
  assert.deepEqual(await manager.recoverConfiguredOrphans(),[]);
  assert.equal((await chrome.tabs.get(blank.id)).url,'about:blank');
});

test('extension only leases verified WebHelm idle tabs, never marker or pending-navigation tabs',async()=>{
  const chrome=fakeChrome(),manager=new WorkspaceManager(chrome);
  const group=await manager.create('WebHelm',1);
  const tabId=group.tabIds[0];
  const marker=chrome.runtime.getURL('helm.html?workspace=WebHelm&role=marker');
  await chrome.tabs.update(tabId,{url:marker});
  await assert.rejects(()=>manager.acquireIdentity('WebHelm'),/pool is exhausted/);
  assert.equal((await chrome.tabs.get(tabId)).url,marker);

  await chrome.tabs.update(tabId,{url:manager.idleUrl('WebHelm')});
  const query=chrome.tabs.query.bind(chrome.tabs);
  chrome.tabs.query=async options=>(await query(options)).map(tab=>
    tab.id===tabId?{...tab,pendingUrl:'https://example.com/pending-navigation'}:tab);
  await assert.rejects(()=>manager.acquireIdentity('WebHelm'),/pool is exhausted/);
  chrome.tabs.query=query;
  const lease=await manager.acquireIdentity('WebHelm');
  assert.equal(lease.tabId,tabId);
  assert.equal((await chrome.tabs.get(tabId)).url,lease.identityUrl);
});

test('extension never re-leases role=idle tab still held by live daemon Session',async()=>{
  const chrome=fakeChrome(),manager=new WorkspaceManager(chrome);
  const group=await manager.create('WebHelm',1);
  const tabId=group.tabIds[0];
  // Chrome may still show the old idle URL after a daemon Session owns the tab.
  manager.setOwnershipProvider(async()=>[{session_id:'live',workspace:'WebHelm',tabId,tabIds:[tabId]}]);
  await assert.rejects(()=>manager.acquireIdentity('WebHelm'),/pool is exhausted/);
  assert.equal((await chrome.tabs.get(tabId)).url,manager.idleUrl('WebHelm'));

  manager.setOwnershipProvider(async()=>[]);
  const lease=await manager.acquireIdentity('WebHelm');
  assert.equal(lease.tabId,tabId,'reuse only after Session actually releases its lease');
});

test('daemon-provided active and pending tab IDs cannot be double-allocated',async()=>{
  const chrome=fakeChrome(),manager=new WorkspaceManager(chrome);
  const group=await manager.create('WebHelm',3);
  const oldId=group.tabIds[0];
  manager.setOwnershipProvider(async()=>null,'daemon Session snapshot is stale');
  const first=await manager.acquireIdentity('WebHelm',[oldId]);
  assert.notEqual(first.tabId,oldId,'reserved idle-looking tab must be skipped');
  assert.equal((await chrome.tabs.get(oldId)).url,manager.idleUrl('WebHelm'));
  const second=await manager.acquireIdentity('WebHelm',[oldId,first.tabId]);
  assert.notEqual(second.tabId,oldId);
  assert.notEqual(second.tabId,first.tabId);
  await assert.rejects(()=>manager.acquireIdentity('WebHelm',[oldId,first.tabId,second.tabId]),/pool is exhausted/);
  const originals=[oldId,first.tabId,second.tabId];
  assert.equal(new Set(originals).size,3);
});

test("native New Tab with managed opener stays outside the rightmost workspace", async () => {
  const chrome = fakeChrome();
  const manager = new WorkspaceManager(chrome);
  const workspace = await manager.create("WebHelm", 2);
  const lease = await manager.acquire("WebHelm", "https://example.com/");
  const child = await chrome.tabs.create({url: "chrome://newtab/", openerTabId: lease.tabId, active: true});
  await chrome.tabs.group({groupId: workspace.groupId, tabIds: [child.id]});
  const result = await manager.inheritWorkspaceForCreatedTab(child);
  assert.equal(result.releasedUnexpected, true);
  assert.equal((await chrome.tabs.get(child.id)).groupId, -1);
  assert.equal(manager.isOwnedTab(await chrome.tabs.get(child.id)), false);
  assert.equal((await chrome.tabs.get(lease.tabId)).groupId, workspace.groupId);
});

test('orphan recovery protects blank popup ancestry only while its same-workspace opener is leased',async()=>{
 const chrome=fakeChrome();
 let now=1_000;
 const manager=new WorkspaceManager(chrome,{now:()=>now,orphanGraceMs:60_000});
 const workspace=await manager.create('WebHelm',8);
 const active=await manager.acquireIdentity('WebHelm');
 await chrome.tabs.update(active.tabId,{url:'https://example.test/'});
 const child=await chrome.tabs.create({url:'about:blank',active:false,openerTabId:active.tabId});
 const grandchild=await chrome.tabs.create({url:'about:blank',active:false,openerTabId:child.id});
 const unrelated=await chrome.tabs.create({url:'about:blank',active:false});
 await chrome.tabs.group({groupId:workspace.groupId,tabIds:[child.id,grandchild.id,unrelated.id]});
 let sessions=[{session_id:'active',workspace:'WebHelm',tabId:active.tabId,tabIds:[active.tabId]}];
 manager.setOwnershipProvider(async()=>sessions);
 await manager.recoverConfiguredOrphans();
 now+=60_001;
 const recovered=await manager.recoverConfiguredOrphans();
 assert.deepEqual(recovered.map(r=>r.tabId),[unrelated.id]);
 assert.equal((await chrome.tabs.get(child.id)).url,'about:blank');
 assert.equal((await chrome.tabs.get(grandchild.id)).url,'about:blank');
 sessions=[];
 await manager.recoverConfiguredOrphans();
 now+=60_001;
 assert.deepEqual((await manager.recoverConfiguredOrphans()).map(r=>r.tabId).sort(),[child.id,grandchild.id].sort());
});

test('named Profile migrates only its idle WebHelm group; default title is unchanged',async()=>{
 const chrome=fakeChrome(),manager=new WorkspaceManager(chrome);
 const before=await manager.create('WebHelm',3);
 const lease=await manager.acquireIdentity('WebHelm');
 assert.equal((await manager.migrateDefaultWorkspace(1,'work')).deferred,'active-sessions');
 await manager.release('WebHelm',lease.tabId);
 const r=await manager.migrateDefaultWorkspace(0,'work');
 assert.equal(r.name,'WebHelm - work');
 const after=await manager.status('WebHelm - work');
 assert.equal(after.groupId,before.groupId);
 assert.deepEqual(after.tabIds,before.tabIds);
 assert.equal((await manager.status('WebHelm')).initialized,false);
});
