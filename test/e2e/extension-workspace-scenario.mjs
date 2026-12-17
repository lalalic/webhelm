import {spawn,spawnSync} from 'node:child_process';
import path from 'node:path';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {stageExtension,EXTENSION_ID} from '../../runtime/extension-manager.mjs';

export async function runWorkspaceScenario({RUNTIME_VERSION, attach, beforeMigration, cdp, env, evaluate, first, legacyIndex, mouseClick, ordinary, pinned, repo, request, rpc, waitFor, worker, workerSid}) {

  const helperProof=await request({op:'exec',session_id:first.session_id,
    code:"console.log(typeof cdp, typeof helpers.cdp, !!(await layout_diagnostics()).cssLayoutViewport, await policy_test())"});
  assert.equal(helperProof.ok,true,JSON.stringify(helperProof));
  assert.equal(helperProof.stdout,'undefined undefined true true');
  console.log('PRIVATE CDP PASS: default CDP absent, local diagnostics helper works, forbidden lifecycle command rejected');

  workerSid=await attach(worker.targetId);
  // New installations use the loopback Idle origin; older Chrome profiles
  // may still use the extension URL. Both must preserve the same leased tab.
  const idleOrigin=await evaluate(workerSid,
    "chrome.storage.local.get('webhelm.idle-origin.v1').then(r=>r['webhelm.idle-origin.v1'])");
  const idleUrl=name=>`${idleOrigin||'chrome-extension://'+EXTENSION_ID}/helm.html?workspace=${encodeURIComponent(name)}&role=idle`;
  const badgeText=()=>evaluate(workerSid,'chrome.action.getBadgeText({})');
  assert.equal(await waitFor(async()=>await badgeText()==='1'?'1':null,'badge one Session'),'1');
  await waitFor(async()=>{
    const status=await rpc(workerSid,'workspace.control.status');
    return status.sessions?.some(session=>session.session_id===first.session_id && Number.isInteger(session.tabId))?true:null;
  },'daemon tab ownership snapshot');
  const liveGroup=(await rpc(workerSid,'workspace.list')).workspaces.find(w=>w.name==='WebHelm');
  // Model an abandoned daemon lease, not an unowned Chrome-created blank tab
  // (the extension deliberately ungroups unrelated blank tabs).
  const orphanLease=await rpc(workerSid,'workspace.acquireIdentity',{name:'WebHelm'});
  const orphanTab=await evaluate(workerSid,`chrome.tabs.update(${orphanLease.tabId},{url:'about:blank',active:false})`);
  const firstLease=await rpc(workerSid,'workspace.acquireIdentity',{name:'WebHelm'});
  await rpc(workerSid,'workspace.release',{name:'WebHelm',tabId:firstLease.tabId});
  const beforeRecovery=(await rpc(workerSid,'workspace.status',{name:'WebHelm'})).physicalTabs;
  await sleep(61_000);
  const recoveryLease=await rpc(workerSid,'workspace.acquireIdentity',{name:'WebHelm'});
  await rpc(workerSid,'workspace.release',{name:'WebHelm',tabId:recoveryLease.tabId});
  const recoveredOrphan=await evaluate(workerSid,`chrome.tabs.get(${orphanTab.id})`);
  assert.equal(recoveredOrphan.url,idleUrl('WebHelm'));
  assert.equal(recoveredOrphan.id,orphanTab.id,'orphan recovery navigates the original Chrome tab');
  assert.equal((await rpc(workerSid,'workspace.status',{name:'WebHelm'})).physicalTabs,beforeRecovery,
    'orphan recovery neither replaces nor adds a managed tab');
  const activeTarget=(await cdp('Target.getTargetInfo',{targetId:first.target_id})).targetInfo;
  assert.equal(activeTarget.targetId,first.target_id,'daemon-owned active Session tab was not recovered');
  console.log('ORPHAN RECOVERY PASS: same tab identity retained; daemon-owned Session excluded');
  let groups=await rpc(workerSid,'workspace.list');
  assert.ok(groups.workspaces.some(w=>w.name==='WebHelm'));
  assert.ok(!groups.workspaces.some(w=>w.name==='Harness'));
  const webhelmId=groups.workspaces.find(w=>w.name==='WebHelm').groupId;
  const order=await evaluate(workerSid,`chrome.tabs.query({}).then(tabs=>tabs.filter(tab=>tab.windowId===${pinned.windowId}).map(({id,index,pinned,groupId})=>({id,index,pinned,groupId})).sort((a,b)=>a.index-b.index))`);
  assert.equal(order[0].id,pinned.id,'pinned tab remains leftmost');
  assert.equal(order.find(tab=>tab.groupId===webhelmId)?.index,legacyIndex,
    'legacy migration preserves the actual Chrome tab group position');
  const ordinaryBefore=beforeMigration.find(tab=>tab.id===ordinary.id)?.index;
  const ordinaryAfter=order.find(tab=>tab.id===ordinary.id)?.index;
  assert.ok(Number.isInteger(ordinaryAfter),'unowned ordinary tab is not removed');
  assert.equal(Math.sign(ordinaryAfter-order.find(tab=>tab.groupId===webhelmId).index),
    Math.sign(ordinaryBefore-legacyIndex),'migration preserves ordinary tab relative to the group');
  console.log('GROUP MIGRATION ORDER PASS:',JSON.stringify(order.slice(0,4)));
  const preservedTargetId=first.target_id;
  const stopped=await request({op:'stop',session_id:first.session_id});
  assert.equal(stopped.returned_to_idle,true);
  assert.equal(stopped.returned_tabs,1);
  assert.equal(stopped.closed_tabs,0);
  const info=(await cdp('Target.getTargetInfo',{targetId:preservedTargetId})).targetInfo;
  assert.equal(info.targetId,preservedTargetId);
  assert.equal(info.url,idleUrl('WebHelm'));
  assert.equal(await waitFor(async()=>await badgeText()==='0'?'0':null,'badge zero Sessions'),'0');
  console.log('SESSION CLOSE PASS: original CDP tab retained at helm.html idle:',preservedTargetId);

  const preLease=await rpc(workerSid,'workspace.acquireIdentity',{name:'WebHelm'});
  assert.match(preLease.identityUrl,new RegExp('tabId='+preLease.tabId+'(?:&|$)'));
  assert.equal(preLease.idleUrl,idleUrl('WebHelm'));
  await rpc(workerSid,'workspace.release',{name:'WebHelm',tabId:preLease.tabId});

  await assert.rejects(request({op:'start',workspace:'VlogMusic'}),/does not exist|must provision/);
  const missing=(await rpc(workerSid,'workspace.list')).workspaces;
  assert.ok(!missing.some(w=>w.name==='VlogMusic'),'refused start did not create a Workspace');
  // An extension page used by a browser Session must not provision groups.
  const untrustedPage=(await cdp('Target.createTarget',{url:`chrome-extension://${EXTENSION_ID}/popup.html`})).targetId;
  const untrustedSid=await attach(untrustedPage);
  const untrusted=await waitFor(async()=>evaluate(untrustedSid,`chrome.runtime.sendMessage({method:'workspace.create',args:{name:'VlogMusic'}})`),'restricted extension management');
  assert.equal(untrusted.ok,false);
  assert.match(untrusted.error.message,/application daemon API/);
  await cdp('Target.closeTarget',{targetId:untrustedPage});
  const appCreated=await request({op:'workspace-create',name:'Custom',pool_size:8});
  assert.equal(appCreated.name,'Custom');
  const afterCreate=await evaluate(workerSid,`chrome.tabs.query({windowId:${pinned.windowId}}).then(tabs=>tabs.map(({id,index,groupId})=>({id,index,groupId})).sort((a,b)=>a.index-b.index))`);
  const leftmostUnpinned = afterCreate.find(tab => tab.id === pinned.id).index + 1;
  assert.equal(afterCreate[leftmostUnpinned].groupId,appCreated.groupId,'new custom group is leftmost after pinned tabs');
  assert.ok(afterCreate.find(tab=>tab.id===ordinary.id).index > leftmostUnpinned);
  console.log('NEW GROUP LEFTMOST PASS:',JSON.stringify(afterCreate.slice(0,4)));
  const maliciousPage=(await cdp('Target.createTarget',{url:`chrome-extension://${EXTENSION_ID}/helm.html`})).targetId;
  const maliciousSid=await attach(maliciousPage);
  await waitFor(async()=>evaluate(maliciousSid,"typeof chrome !== 'undefined' && !!chrome.runtime"),'extension page ready');
  for (const method of ['workspace.acquireIdentity','workspace.acquire','workspace.releaseAll','workspace.resize','workspace.configure']) {
    const denied=await evaluate(maliciousSid,`chrome.runtime.sendMessage({method:${JSON.stringify(method)},args:{name:'Custom',poolSize:16}})`);
    assert.equal(denied.ok,false,method+' cannot mutate application workspaces through an extension page');
    assert.match(denied.error.message,/application daemon API/);
  }
  await cdp('Target.closeTarget',{targetId:maliciousPage});

  const main=await request({op:'start',url:'data:text/html,%3Ctitle%3EWebHelm%20test%3C%2Ftitle%3E'});
  const custom=await request({op:'start',workspace:'Custom',url:'data:text/html,%3Ctitle%3ECustom%20test%3C%2Ftitle%3E'});
  assert.equal(main.workspace,'WebHelm');
  assert.equal(custom.workspace,'Custom');
  const runCli=(...args)=>spawnSync(process.execPath,[path.join(repo,'runtime/cli.mjs'),...args],{
    encoding:'utf8',env,timeout:12000,
  });
  const listed=runCli('session','list');
  assert.equal(listed.status,0,listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).sessions.map(s=>s.session_id),[main.session_id]);
  const denied=runCli('session','stop',custom.session_id);
  assert.equal(denied.status,1,'CLI may not stop an application-owned Session');
  assert.match(denied.stderr,/not owned by the WebHelm CLI workspace/);
  const helpers=await request({op:'exec',session_id:main.session_id,code:"console.log(typeof workspace_create,typeof workspace_resize,typeof workspace_delete)"});
  assert.equal(helpers.stdout,'undefined undefined undefined');
  assert.equal(await waitFor(async()=>await badgeText()==='2'?'2':null,'badge two Sessions'),'2');
  const popupTarget=(await cdp('Target.createTarget',{url:`chrome-extension://${EXTENSION_ID}/popup.html`})).targetId;
  const popupSid=await attach(popupTarget);
  const displayed=await waitFor(async()=>{
    const v=await evaluate(popupSid,`({
      text:document.body.innerText,
      daemon:document.querySelector('#daemon-status')?.textContent,
      shownVersion:document.querySelector('#extension-version')?.textContent,
      manifestVersion:chrome.runtime.getManifest().version,
      duplicateTitle:!!document.querySelector('header h1'),
      groups:[...document.querySelectorAll('.workspace-row')].map(row=>({
        label:row.querySelector('.workspace-title strong')?.textContent,
        stats:row.querySelector('.workspace-details')?.textContent,
        action:row.querySelector('.workspace-title button')?.getAttribute('aria-label'),
        iconOnly:!!row.querySelector('.workspace-title button svg')&&!row.querySelector('.workspace-title button')?.textContent,
      })),
      hasGlobalStop:!!document.querySelector('#clear'),
      hasTotals:!!document.querySelector('.stats'),
      queueHidden:document.querySelector('#queue-list')?.hidden,
      hasGeneralQueueHeading:!!document.querySelector('#queue-heading'),
      hasEmptyQueueText:document.body.innerText.includes('No queue entries'),
      height:document.body.scrollHeight,
    })`);
    return v?.daemon==='Online' && v.groups.length===2 && v.groups.every(group=>/^\d+ idle$/.test(group.stats))?v:null;
  },'two-group popup');
  assert.equal(displayed.shownVersion,`v${RUNTIME_VERSION}`,'popup must show the published Runtime version');
  assert.equal(displayed.manifestVersion,RUNTIME_VERSION,'Extension must match the published Runtime version');
  assert.equal(displayed.duplicateTitle,false,'the workspace name appears only in its own row');
  assert.equal(displayed.hasGlobalStop,false);
  assert.equal(displayed.hasTotals,false);
  assert.equal(displayed.queueHidden,true,'empty queue has no visible section');
  assert.equal(displayed.hasGeneralQueueHeading,false,'no redundant global Queue heading');
  assert.equal(displayed.hasEmptyQueueText,false,'no empty queue placeholder');
  assert.ok(displayed.groups.every(group=>group.action==='Clear sessions'&&group.iconOnly));
  assert.ok(displayed.groups.every(group=>/^\d+ idle$/.test(group.stats)));
  assert.ok(displayed.height<450,'popup remains compact with two active workspaces');
  console.log('COMPACT WORKSPACE UI',JSON.stringify({groups:displayed.groups,height:displayed.height}));
  // A hidden group is presentation-only: it remains a real Chrome group,
  // daemon Session owner and application API resource.
  const beforeHide = await rpc(workerSid,'workspace.status',{name:'Custom'});
  const hidden = await request({op:'workspace-configure',name:'Custom',show_in_menu:false});
  assert.equal(hidden.showInMenu,false);
  assert.equal(hidden.groupId,beforeHide.groupId);
  assert.deepEqual(hidden.leasedTabIds,beforeHide.leasedTabIds);
  assert.equal((await rpc(workerSid,'workspace.list')).workspaces.find(w=>w.name==='Custom').showInMenu,false);
  await waitFor(async()=>{
    const state=await rpc(workerSid,'workspace.control.status');
    return state.workspaces.length===1 && state.workspaces[0].name==='WebHelm' &&
      state.totalSessions===2 && state.sessions.some(s=>s.session_id===custom.session_id);
  },'Custom group hidden in popup yet session and capacity kept');
  await waitFor(async()=>evaluate(popupSid,`[...document.querySelectorAll('.workspace-title strong')].every(x=>x.textContent!=='Custom')`),
    'Custom hidden from extension menu');
  const redisplayed = await request({op:'workspace-configure',name:'Custom',show_in_menu:true});
  assert.equal(redisplayed.showInMenu,true);
  await waitFor(async()=>evaluate(popupSid,`[...document.querySelectorAll('.workspace-title strong')].some(x=>x.textContent==='Custom')`),
    'Custom restored in popup');
  const hiddenCreated = await request({op:'workspace-create',name:'QuietGroup',pool_size:2,show_in_menu:false});
  assert.equal(hiddenCreated.showInMenu,false);
  assert.equal((await rpc(workerSid,'workspace.list')).workspaces.find(w=>w.name==='QuietGroup').showInMenu,false);
  assert.equal((await rpc(workerSid,'workspace.control.status')).workspaces.some(w=>w.name==='QuietGroup'),false);
  await request({op:'workspace-delete',name:'QuietGroup'});
  console.log('WORKSPACE MENU VISIBILITY API PASS: Custom hidden/revealed with active Session; QuietGroup hidden at creation');

  // Keep Alive is attached to the site URL, not to a Session. The Session can
  // subsequently navigate away or stop without removing the registered site.
  const registeredOrigin='https://example.invalid';
  const firstSite=await request({op:'exec',session_id:main.session_id,
    code:"await goto_url('https://example.invalid/account?token=not-saved',{wait:false})"});
  assert.equal(firstSite.ok,true,JSON.stringify(firstSite));
  // A Custom-Workspace Session visiting the same HTTPS site must not expose
  // Keep Alive, and must be rejected by the Service Worker even if invoked
  // directly (UI hiding alone is insufficient).
  const customSite=await request({op:'exec',session_id:custom.session_id,
    code:"await goto_url('https://example.invalid/custom',{wait:false})"});
  assert.equal(customSite.ok,true,JSON.stringify(customSite));
  await waitFor(async()=>{
    const state=await rpc(workerSid,'workspace.control.status');
    return state.workspaces.find(w=>w.name==='Custom')?.sessions[0]?.tab_url?.startsWith('https://example.invalid');
  },'Custom Session HTTPS navigation');
  await assert.rejects(rpc(workerSid,'workspace.control.site.toggle',{sessionId:custom.session_id,enabled:true}),
    /only from a WebHelm Session/);
  await waitFor(async()=>evaluate(popupSid,`(()=>{const sections=[...document.querySelectorAll('.workspace-row')];const custom=sections.find(r=>r.querySelector('.workspace-title strong')?.textContent==='Custom');return custom && ![...custom.querySelectorAll('.session-row button')].some(b=>/Keep Alive/.test(b.getAttribute('aria-label')||''))})()`),
    'Custom workspace has no Keep Alive toggle');
  await waitFor(async()=>evaluate(popupSid,`[...document.querySelectorAll('.session-row button')].some(button=>button.getAttribute('aria-label')==='Enable Keep Alive for this site')`),
    'site Keep Alive button on leased tab');
  const siteSid=await attach(main.target_id);
  await waitFor(async()=>evaluate(siteSid,"document.readyState==='complete'"),'account document loaded');
  await evaluate(siteSid,"document.title='Keep Alive Test Account'");
  await cdp('Target.activateTarget',{targetId:main.target_id});
  await waitFor(async()=>evaluate(popupSid,"!document.getElementById('keepalive-add').hidden"),'active unregistered HTTPS tab shows plus');
  await evaluate(popupSid,"document.getElementById('keepalive-add').click()");
  const siteAdded=await waitFor(async()=>{
    const state=await rpc(workerSid,'workspace.control.status');
    return state.keptSites.find(site=>site.id===registeredOrigin);
  },'site registered');
  assert.equal(siteAdded.url,registeredOrigin+'/account');
  assert.equal(JSON.stringify(siteAdded).includes('not-saved'),false);
  assert.equal(siteAdded.title,'Keep Alive Test Account');
  assert.equal(await waitFor(async()=>evaluate(popupSid,"document.querySelector('.keepalive-row .tab-title')?.textContent==='Keep Alive Test Account'"),'document title shown in Extension popup'),true);
  assert.equal(await waitFor(async()=>evaluate(popupSid,"document.getElementById('keepalive-add').hidden"),'registered domain hides plus'),true);
  await evaluate(workerSid,`(async()=>{const key='webhelm.keepalive.sites.v1',data=await chrome.storage.local.get(key);const sites=data[key];delete sites.find(s=>s.id==='https://example.invalid').title;await chrome.storage.local.set({[key]:sites})})()`);
  await evaluate(siteSid,"document.title='Creator Studio Restored Title'");
  await waitFor(async()=>evaluate(workerSid,
    "chrome.storage.local.get('webhelm.keepalive.sites.v1').then(r=>r['webhelm.keepalive.sites.v1'].find(s=>s.id==='https://example.invalid')?.title==='Creator Studio Restored Title')"),
    'legacy site title is backfilled in Chrome local storage');
  await evaluate(siteSid,"document.title='Keep Alive Test Account'");
  await waitFor(async()=>evaluate(workerSid,
    "chrome.storage.local.get('webhelm.keepalive.sites.v1').then(r=>r['webhelm.keepalive.sites.v1'].find(s=>s.id==='https://example.invalid')?.title==='Keep Alive Test Account')"),
    'valid title changes are persisted');
  const loginRequired=await waitFor(async()=>{
    const state=await rpc(workerSid,'workspace.control.status');
    return state.keptSites.find(entry=>entry.id===registeredOrigin && entry.status==='login_required' && entry.reason==='login_required') || null;
  },'platform heartbeat reports login required');
  assert.equal(loginRequired.platform,'e2e-platform');
  const compact=await waitFor(async()=>evaluate(popupSid,`(()=>{const row=document.querySelector('.keepalive-row'),dot=row?.querySelector('.keepalive-status'),label=row?.querySelector('.keepalive-name'),remove=row?.querySelector('.keepalive-remove[aria-label^="Remove "]');return dot?.dataset.status==='offline'&&label&&remove&&row.children.length===4?{rowHeight:row.getBoundingClientRect().height,dotColor:getComputedStyle(dot).backgroundColor,greenLabel:label.classList.contains('is-logged-in'),removeLabel:remove.getAttribute('aria-label'),text:row.innerText,children:row.children.length}:null})()`),
    'compact red login-required site row');
  assert.ok(compact.rowHeight <= 32,'one-line site row stays compact');
  assert.equal(compact.children,4,'offline site has an explicit recheck control');
  assert.equal(loginRequired.paused,false);
  assert.equal(compact.greenLabel,false);
  assert.equal(compact.dotColor,'rgb(174, 56, 73)');
  await waitFor(async()=>evaluate(workerSid,"chrome.action.getTitle({}).then(t=>t.includes('1 Keep Alive site offline'))"),'red toolbar offline indicator');
  assert.deepEqual(await evaluate(workerSid,'chrome.action.getBadgeBackgroundColor({})'),[174,56,73,255]);
  assert.match(compact.removeLabel,/Remove example.invalid/);
  assert.ok(!compact.text.includes('Login required'),'status is shown by color, not a second line');
  assert.equal(await evaluate(popupSid,"!!document.querySelector('.keepalive-row button[aria-label=\"Retry login check\"]')"),true);
  await evaluate(popupSid,"document.querySelector('.keepalive-row button[aria-label=\"Retry login check\"]').click()");
  const rechecking=await waitFor(async()=>{
    const state=await rpc(workerSid,'workspace.control.status');
    return state.keptSites.find(entry=>entry.id===registeredOrigin && entry.revision!==siteAdded.revision) || null;
  },'manual recheck resets only the selected site heartbeat schedule');
  assert.deepEqual(await rpc(workerSid,'workspace.control.site.report',{
    id:siteAdded.id,revision:siteAdded.revision,status:'login_required'}),{ignored:true});
  const markedAlive=await rpc(workerSid,'workspace.control.site.report',{
    id:siteAdded.id,revision:rechecking.revision,status:'alive',platform:'e2e-platform'});
  assert.equal(markedAlive.ok,true);
  const green=await waitFor(async()=>evaluate(popupSid,`(()=>{const dot=document.querySelector('.keepalive-status'),label=document.querySelector('.keepalive-name');return dot?.dataset.status==='alive'&&label?.classList.contains('is-logged-in')?{color:getComputedStyle(dot).backgroundColor,title:label.title}:null})()`),
    'green logged-in site row');
  assert.notEqual(green.color,compact.dotColor);
  assert.match(green.title,/Logged in/);
  await waitFor(async()=>evaluate(workerSid,"chrome.action.getTitle({}).then(t=>!t.includes('Keep Alive site offline'))"),'toolbar recovers after heartbeat');
  console.log('COMPACT KEEP ALIVE UI PASS: one-line red/green status and accessible remove');
  await waitFor(async()=>(await request({op:'list'})).session_count===2,
    'temporary heartbeat Session released');
  console.log('PLATFORM HEARTBEAT PASS: optional Action returned login_required, temporary Session released');
  console.log('KEEP ALIVE SITE TOGGLE PASS: website registered without token or Session binding');
  // Real isolated Chrome: title resolution and tab activation use the leased tab,
  // not a generated session identifier. Do not touch signed-in Chrome tabs.
  const titlePage='data:text/html,%3Ctitle%3EReview%20Target%20Tab%3C%2Ftitle%3E';
  const navigation=await request({op:'exec',session_id:main.session_id,
    code:`console.log(await goto_url(${JSON.stringify(titlePage)}));`});
  assert.equal(navigation.ok,true,JSON.stringify(navigation));
  const tabTitle=await waitFor(async()=>evaluate(popupSid,
    `[...document.querySelectorAll('.tab-title')].some(button=>button.textContent==='Review Target Tab')`),
    'popup real tab title');
  assert.equal(tabTitle,true);
  // Legacy entry must retain the title after observing it once, even when
  // the original tab is no longer on the registered URL.
  const storedTitle=await evaluate(workerSid,`chrome.storage.local.get('webhelm.keepalive.sites.v1').then(r=>r['webhelm.keepalive.sites.v1'].find(s=>s.id==='https://example.invalid')?.title)`);
  assert.equal(storedTitle,'Keep Alive Test Account');
  assert.equal(await waitFor(async()=>evaluate(popupSid,
    "document.querySelector('.keepalive-row .keepalive-name')?.textContent==='Keep Alive Test Account'"),
    'saved site title survives tab navigation'),true);
  console.log('KEEP ALIVE TITLE PERSISTENCE PASS: title remains after tab navigates away');
  await evaluate(popupSid,`[...document.querySelectorAll('.tab-title')].find(button=>button.textContent==='Review Target Tab').click()`);
  const activated=await waitFor(async()=>{
    const tabs=await evaluate(workerSid,"chrome.tabs.query({active:true})");
    return tabs.some(tab=>tab.title==='Review Target Tab');
  },'Session tab activation');
  assert.equal(activated,true);
  console.log('SESSION TITLE ACTIVATION PASS');

  assert.equal((await request({op:'ping'})).queue_paused,true);
  const receipt=await request({op:'queue-enqueue',platform:'chatgpt',queue:'new-turn',config:{
    thread_id:'webhelm-e2e-title-test',message:'Review this draft\nprivate next line',idempotency_key:'webhelm-e2e-title-entry',mergeable:true,
  }});
  assert.equal(receipt.ok,true);
  const queueDisplayed=await waitFor(async()=>evaluate(popupSid,
    `(()=>{const title=document.querySelector('.queue-title'),detail=document.querySelector('.queue-meta'),remove=document.querySelector('.queue-remove');return {
      title:title?.textContent,heading:document.querySelector('.queue-platform-title')?.textContent,
      remove:remove?.textContent,removeLabel:remove?.getAttribute('aria-label'),
      titleSize:title?parseFloat(getComputedStyle(title).fontSize):null,
      detailSize:detail?parseFloat(getComputedStyle(detail).fontSize):null,
      removeWidth:remove?.getBoundingClientRect().width,
      queueVisible:!document.querySelector('#queue-list')?.hidden,
      threadId:document.querySelector('.queue-thread-link')?.textContent,
      threadHref:document.querySelector('.queue-thread-link')?.getAttribute('href'),
      titleTag:title?.tagName,
      titleWeight:title?getComputedStyle(title).fontWeight:null,
    }})()`)
    .then(row=>row.title==='Review this draft'&&row.remove==='×'?row:null), 'compact queue row with icon button');
  assert.equal(queueDisplayed.heading,'chatgpt Queue');
  assert.equal(queueDisplayed.threadId,'webhelm-e2e-title-test');
  assert.match(queueDisplayed.threadHref,/^https:\/\/chatgpt.com\/c\/webhelm-e2e-title-test$/);
  assert.equal(queueDisplayed.titleTag,'SPAN','request title is plain text, not a link or button');
  assert.equal(queueDisplayed.titleWeight,'400','request title is not bold');
  assert.equal(queueDisplayed.queueVisible,true);
  assert.match(queueDisplayed.removeLabel,/Cancel Review this draft/);
  assert.ok(queueDisplayed.titleSize<=10,'queue title smaller than workspace session title');
  assert.ok(queueDisplayed.detailSize<=9,'queue state text stays compact');
  assert.ok(queueDisplayed.removeWidth<=22,'remove uses a compact icon button');
  // A large real durable backlog must be compact by thread rather than
  // obscuring the Keep Alive sites or encouraging bulk cancellation.
  for(let i=0;i<12;i++) {
    const queued=await request({op:'queue-enqueue',platform:'chatgpt',queue:'new-turn',config:{
      thread_id:'webhelm-e2e-same-thread-backlog',message:`Pending turn ${i}`,
      idempotency_key:`webhelm-e2e-pending-${i}`,
    }});
    assert.equal(queued.ok,true);
  }
  const grouped=await waitFor(async()=>evaluate(popupSid,`(()=>({
    rows:document.querySelectorAll('.queue-row').length,
    threadIds:[...document.querySelectorAll('.queue-thread-link')].map(n=>n.textContent),
    kept:document.querySelectorAll('.keepalive-row').length,
    hasToggle:!!document.querySelector('#queue-toggle'),
    entries:[...document.querySelectorAll('.queue-row')].map(n=>({
      title:n.querySelector('.queue-title')?.textContent,
      meta:n.querySelector('.queue-meta')?.textContent,
    })),
  }))()`).then(x=>x.rows===13?x:null),'13 messages grouped under two thread IDs');
  assert.deepEqual(grouped.threadIds,['webhelm-e2e-title-test','webhelm-e2e-same-thread-backlog']);
  assert.equal(grouped.kept,1);
  assert.equal(grouped.hasToggle,false);
  assert.equal(grouped.entries[0].title,'Review this draft');
  for(let i=0;i<12;i++){
    assert.equal(grouped.entries[i+1].title,'Pending turn '+i);
    assert.match(grouped.entries[i+1].meta,/^[(][0-9]+[smhd]\/0[)]$/);
  }
  console.log('QUEUE THREAD GROUP PASS: 2 thread IDs, 13 individually visible messages');
  const frozen=await evaluate(popupSid,'document.querySelector(".queue-row .queue-meta").textContent');
  await new Promise(resolve=>setTimeout(resolve,1250));
  assert.equal(await evaluate(popupSid,'document.querySelector(".queue-row .queue-meta").textContent'),
    frozen,'elapsed time is static while popup remains open');
  await evaluate(popupSid,'globalThis.__queueThreadNode=document.querySelector(".queue-thread-link")');
  await mouseClick(popupSid,'.queue-thread-link');
  assert.equal(await evaluate(popupSid,'document.querySelector(".queue-thread-link")===globalThis.__queueThreadNode'),true,
    'the popup retains the thread link node across refresh');
  const opened=await waitFor(async()=>{
    const tabs=await evaluate(workerSid,'chrome.tabs.query({})');
    return tabs.some(tab=>tab.url?.startsWith('https://chatgpt.com/c/webhelm-e2e-title-test'));
  },'thread ID link opens thread');
  assert.equal(opened,true);
  await mouseClick(popupSid,'.queue-thread-link');
  const focusedQueueTabs=await waitFor(async()=>{const tabs=await evaluate(workerSid,"chrome.tabs.query({}).then(tabs=>tabs.filter(tab=>tab.url?.startsWith('https://chatgpt.com/c/webhelm-e2e-title-test')).map(tab=>({id:tab.id,active:tab.active})))");return tabs.length===1&&tabs[0].active?tabs:null},"existing queue destination focused");
  assert.equal(focusedQueueTabs.length,1,'repeated title click focuses the existing destination instead of opening a duplicate');
  assert.equal(focusedQueueTabs[0].active,true);
  await mouseClick(popupSid,'.queue-row button:last-child');
  await waitFor(async()=>{
    const queue=await request({op:'queue-list'});
    return !queue.items.some(item=>item.id===receipt.queue_id);
  },'queue item removal');
  await waitFor(async()=>{
    const status=await rpc(workerSid,'workspace.control.status');
    return status.lastResult?.queue_id===receipt.queue_id && status.lastResult.ok;
  },'queue removal acknowledgement from daemon');
  await waitFor(async()=>{
    const msg=await evaluate(popupSid,"document.querySelector('#message').textContent");
    return !msg.includes('Waiting for WebHelm daemon')?true:null;
  },'popup status refresh');
  assert.doesNotMatch(await evaluate(popupSid,"document.querySelector('#message').textContent"),/Queue entry removed/);
  console.log('QUEUE COMPACT STATIC TIME / THREAD LINK / SILENT REMOVE PASS');
  await waitFor(async()=>evaluate(popupSid,"[...document.querySelectorAll('.workspace-title button')].every(button=>!button.disabled)"),'popup operations ready');

  await evaluate(popupSid,`[...document.querySelectorAll('.workspace-title button')].find(button=>button.parentElement.innerText.includes('Custom')).click()`);
  const chosen=await evaluate(popupSid,`document.querySelector('#confirm-text').textContent`);
  assert.match(chosen,/Custom/);
  await evaluate(popupSid,`document.querySelector('#cancel').click()`);
  assert.equal((await request({op:'list'})).sessions.length,2,'cancel does not stop sessions');
  await evaluate(popupSid,`[...document.querySelectorAll('.workspace-title button')].find(button=>button.parentElement.innerText.includes('Custom')).click()`);
  await evaluate(popupSid,`document.querySelector('#confirm').click()`);
  const after=await waitFor(async()=>(await request({op:'list'})).sessions, 'group stop').then(async()=>
    waitFor(async()=>{const r=await request({op:'list'});return r.sessions.length===1?r:null;},'Custom stop'));
  assert.equal(after.sessions[0].session_id,main.session_id);
  assert.equal(await waitFor(async()=>await badgeText()==='1'?'1':null,'badge one remaining Session'),'1');
  const stillMain=(await cdp('Target.getTargetInfo',{targetId:main.target_id})).targetInfo;
  assert.equal(stillMain.targetId,main.target_id);
  const customIdle=(await cdp('Target.getTargetInfo',{targetId:custom.target_id})).targetInfo;
  assert.equal(customIdle.url,idleUrl('Custom'));
  console.log('GROUP CLEAN PASS: Custom session stopped; WebHelm session preserved');

  await waitFor(async()=>evaluate(popupSid,`(()=>{const row=[...document.querySelectorAll('.workspace-row')].find(r=>r.querySelector('.workspace-title strong')?.textContent==='Custom');return !!row&&!row.querySelector('.workspace-title button')&&document.querySelector('#message').textContent==='';})()`),'empty workspace hides clear control and success message');
  console.log('COMPACT EMPTY WORKSPACE PASS');
  const stopMain=await request({op:'stop',session_id:main.session_id});
  assert.equal(stopMain.returned_to_idle,true);
  assert.equal(await waitFor(async()=>await badgeText()==='0'?'0':null,'badge final zero'),'0');
  assert.equal((await rpc(workerSid,'workspace.control.status')).keptSites.length,1,
    'Keep Alive site persists after its original browser Session stops');
  await evaluate(popupSid,"document.querySelector('.keepalive-row .tab-title').click()");
  await waitFor(async()=>{
    const tabs=await evaluate(workerSid,'chrome.tabs.query({})');
    return tabs.some(tab=>tab.url?.startsWith('https://example.invalid'));
  },'saved site reopened for manual login');
  await evaluate(popupSid,"document.querySelector('.keepalive-row button:last-child').click()");
  await waitFor(async()=>{
    const state=await rpc(workerSid,'workspace.control.status');
    return !state.keptSites.length;
  },'Keep Alive site removed');
  console.log('KEEP ALIVE RESTORE PASS: saved site survives Session stop, opens for login, and removes cleanly');
  const buttonsHidden=await waitFor(async()=>await evaluate(popupSid,`document.querySelectorAll('.workspace-row').length>0 && document.querySelectorAll('.workspace-title button').length===0`)?true:null,'clear-session buttons absent at zero');
  assert.equal(buttonsHidden,true);
  console.log('BADGE PASS: 1 → 0 → 2 → 1 → 0 across real daemon sessions');
  const appOwned=await request({op:'start',workspace:'Custom'});
  const cliOwned=await request({op:'start',workspace:'WebHelm'});
  const stoppedByCli=runCli('session','stop','--all');
  assert.equal(stoppedByCli.status,0,stoppedByCli.stderr);
  const remaining=(await request({op:'list'})).sessions;
  assert.deepEqual(remaining.map(s=>s.session_id),[appOwned.session_id]);
  assert.ok(!remaining.some(s=>s.session_id===cliOwned.session_id));
  await request({op:'stop',session_id:appOwned.session_id});
  console.log('CLI SCOPE PASS: CLI stop --all stops WebHelm, leaves app-owned Custom intact');
  console.log('E2E PASS');
  }
