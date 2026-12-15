import test from 'node:test';
import assert from 'node:assert/strict';
import {ControlChannel} from '../../runtime/extension/control-channel.mjs';
import {summarizeWorkspaces,showSessionTab} from '../../runtime/extension/workspace-summary.mjs';
import {createControlRpc} from '../../runtime/extension/control-rpc.mjs';

const sessions = [
  {session_id:'a123456',workspace:'Harness',last_used_at:100},
  {session_id:'b567890',workspace:'Other',last_used_at:100},
  {session_id:'c345678',workspace:'Other',last_used_at:100},
];
function build() {
  let currentTime = 100000, nextId = 0;
  const storage = {};
  const chrome = {storage:{session:{
    async get(key){return {[key]:structuredClone(storage[key])};},
    async set(record){Object.assign(storage,structuredClone(record));},
  }}};
  const channel = new ControlChannel(chrome,()=>currentTime,()=>`request-${++nextId}`);
  return {channel,advance(ms){currentTime+=ms},storage};
}

test('daemon heartbeat reports only fresh session state',async()=>{
  const {channel,advance} = build();
  assert.equal((await channel.status()).connected,false);
  assert.equal((await channel.status()).sessionCount,null);
  await channel.poll(sessions);
  const status=await channel.status();
  assert.equal(status.connected,true);
  assert.equal(status.sessionCount,3);
  assert.deepEqual(status.sessions,sessions);
  advance(8000);
  assert.equal((await channel.status()).connected,false);
  await assert.rejects(channel.requestStop('stop-all'),/not responding/);
});

test('service-worker control RPC forwards queue state through heartbeat and poll',async()=>{
  const {channel}=build();
  const queue=[{id:'q-1',state:'QUEUED',attempts:0},{id:'q-2',state:'QUEUED',attempts:1}];
  let badgeRefreshes=0;
  const rpc=createControlRpc({control:channel,manager:{async list(){return {workspaces:[]};}},
    summarizeWorkspaces, scheduleBadge(){badgeRefreshes++;}});
  await rpc('workspace.control.heartbeat',{sessions,queue});
  assert.deepEqual((await channel.status()).queue,queue);
  assert.equal(await rpc('workspace.control.poll',{sessions,queue}),null);
  assert.deepEqual((await channel.status()).queue,queue);
  assert.equal(badgeRefreshes,1);
});

test('control poll returns mailbox and footprint in one Extension RPC',async()=>{
  const {channel}=build();
  const footprint={schema:1,window_focused:true,active_chatgpt:false,
    last_activity_at:123456,last_chatgpt_at:null,design_supported:true};
  let polls=0;
  const rpc=createControlRpc({
    control:channel,
    activity:{async snapshot(){polls++;return footprint;}},
    manager:{async list(){return {workspaces:[]};}},
    summarizeWorkspaces,scheduleBadge(){},
  });
  const first=await rpc('workspace.control.poll',{sessions,queue:[]});
  assert.deepEqual(first,{pendingAction:null,footprint});
  assert.equal(polls,1);
  const command=await channel.requestStop('stop-all');
  const second=await rpc('workspace.control.poll',{sessions,queue:[]});
  assert.equal(second.pendingAction.id,command.id);
  assert.deepEqual(second.footprint,footprint);
  assert.equal(polls,2);
});

test('toolbar status resolves current tab titles, activates only an owned session tab, and opens only listed HTTPS URLs',async()=>{
  const {channel}=build();
  const tabCalls=[];
  const chromeApi={
    tabs:{
      async get(tabId){tabCalls.push(['get',tabId]);if(tabId===22)return {id:22,title:'Real ChatGPT Tab',url:'https://chatgpt.com/c/a',windowId:3};throw Error('Missing tab');},
      async update(tabId,options){tabCalls.push(['update',tabId,options]);},
      async query(){return [];},
      async create(options){tabCalls.push(['create',options]);return {id:31,windowId:3};},
    },
    windows:{async update(windowId,options){tabCalls.push(['window',windowId,options]);}},
  };
  const rpc=createControlRpc({control:channel,chromeApi,manager:{async list(){return {workspaces:[{name:'Harness',initialized:true,poolSize:3,idle:2,leased:1}]};}},summarizeWorkspaces,scheduleBadge(){}});
  await channel.poll([{session_id:'active',workspace:'Harness',tabId:22},{session_id:'stale',workspace:'Harness',tabId:23}],
    [{id:'q1',state:'QUEUED',title:'Short message',url:'https://chatgpt.com/c/a'},
     {id:'bad',state:'QUEUED',url:'javascript:alert(1)'}]);
  const state=await rpc('workspace.control.status');
  assert.equal(state.workspaces[0].sessions[0].tab_title,'Real ChatGPT Tab');
  assert.equal(state.workspaces[0].sessions[1].tabId,null);
  assert.deepEqual(await rpc('workspace.control.activateTab',{sessionId:'active'}),{ok:true});
  await assert.rejects(rpc('workspace.control.activateTab',{sessionId:'unknown'}),/no longer active/);
  assert.deepEqual(await rpc('workspace.control.openQueue',{queueId:'q1'}),{ok:true,tabId:31,opened:true});
  await assert.rejects(rpc('workspace.control.openQueue',{queueId:'bad'}),/HTTPS/);
  await assert.rejects(rpc('workspace.control.openQueue',{queueId:'missing'}),/no longer available/);
  assert.deepEqual(tabCalls.slice(-3),[
    ['update',22,{active:true}],['window',3,{focused:true}],['create',{url:'https://chatgpt.com/c/a',active:true}],
  ]);
});

test('queue destination click focuses an exact existing URL without creating a tab',async()=>{
  const {channel}=build();
  const calls=[];
  const chromeApi={
    tabs:{async query(){return [{id:44,windowId:7,url:'https://chatgpt.com/c/a'}];},async update(id,options){calls.push(['tab',id,options]);}},
    windows:{async update(id,options){calls.push(['window',id,options]);}},
  };
  const rpc=createControlRpc({control:channel,chromeApi,manager:{async list(){return {workspaces:[]};}},summarizeWorkspaces,scheduleBadge(){}});
  await channel.poll(sessions,[{id:'q1',state:'BLOCKED',title:'Review',url:'https://chatgpt.com/c/a'}]);
  assert.deepEqual(await rpc('workspace.control.openQueue',{queueId:'q1'}),{ok:true,tabId:44,focused:true});
  assert.deepEqual(calls,[['tab',44,{active:true}],['window',7,{focused:true}]]);
});

test('stop group targets only requested group and is not silently repeated',async()=>{
  const {channel} = build();
  await channel.poll(sessions);
  const command=await channel.requestStop('stop-workspace',undefined,'Other');
  assert.equal(command.id,'request-1');
  const first=await channel.poll(sessions);
  assert.deepEqual(first,{id:'request-1',action:'stop-workspace',workspace:'Other'});
  assert.equal(await channel.poll(sessions),null);
  assert.equal((await channel.status()).request.state,'processing');
  const done=await channel.complete(command.id,{ok:true,stopped_count:2,errors:[]});
  assert.equal(done.ok,true);
  assert.equal(done.stoppedCount,2);
  assert.equal((await channel.status()).request,null);
  assert.equal(await channel.poll([sessions[0]]),null);
});

test('session stop, stop-all, errors, unknown session and expiration',async()=>{
  const {channel,advance} = build();
  await channel.poll(sessions);
  await assert.rejects(channel.requestStop('stop','missing'),/no longer active/);
  await assert.rejects(channel.requestStop('stop-workspace',undefined,'Absent'),/No active sessions/);
  const one=await channel.requestStop('stop','a123456');
  await assert.rejects(channel.requestStop('stop-all'),/already running/);
  assert.deepEqual(await channel.poll(sessions),{id:one.id,action:'stop',sessionId:'a123456'});
  const error=await channel.complete(one.id,{ok:false,error:'Target unavailable'});
  assert.equal(error.error,'Target unavailable');
  const all=await channel.requestStop('stop-all');
  advance(21000);
  assert.equal((await channel.status()).request,null);
  assert.match((await channel.status()).lastResult.error,/expired/);
  assert.equal((await channel.complete(all.id,{ok:true})).ignored,true);
});

test('simultaneous daemon poll and popup command preserve a single command',async()=>{
  const {channel} = build();
  await channel.poll(sessions);
  const [command,polled] = await Promise.all([
    channel.requestStop('stop-workspace',undefined,'Harness'),
    channel.poll(sessions),
  ]);
  assert.equal(command.id,polled.id);
  assert.equal(polled.workspace,'Harness');
});

test('workspace summary aggregates multiple groups without hiding orphan sessions',()=>{
  const groups=[
    {name:'Harness',initialized:true,poolSize:8,idle:2,leased:3},
    {name:'Other',initialized:true,poolSize:5,idle:1,leased:2},
  ];
  const out=summarizeWorkspaces(groups,sessions);
  assert.equal(out.totalAvailable,8); // 5+3, including lazy capacity
  assert.equal(out.totalPhysicalIdle,3);
  assert.equal(out.totalSessions,3);
  assert.equal(out.workspaces[0].sessions.length,1);
  assert.equal(out.workspaces[1].sessions.length,2);
  const partial=summarizeWorkspaces(groups.concat({name:'Missing',initialized:false,reason:'group-missing'}),sessions);
  assert.equal(partial.totalAvailable,null);
  assert.equal(partial.partial,true);
  const orphan=summarizeWorkspaces(groups,[...sessions,{session_id:'o',workspace:'Deleted'}]);
  assert.equal(orphan.totalAvailable,null);
  assert.equal(orphan.workspaces.at(-1).name,'Deleted');
});

test('hidden Workspaces remain in API totals but not popup group listing',async()=>{
  const {channel}=build();
  await channel.poll(sessions);
  const groups=[
    {name:'Harness',initialized:true,poolSize:8,idle:2,leased:3,showInMenu:true},
    {name:'Other',initialized:true,poolSize:5,idle:1,leased:2,showInMenu:false},
  ];
  const chromeApi={storage:{session:{async get(){return {}}},local:{async get(){return {}}}}};
  const rpc=createControlRpc({control:channel,chromeApi,
    manager:{async list(){return {workspaces:groups}}},summarizeWorkspaces,scheduleBadge(){}});
  const state=await rpc('workspace.control.status');
  assert.equal(state.totalSessions,3,'hidden sessions still count in the daemon');
  assert.equal(state.totalAvailable,8,'hidden capacity remains available');
  assert.deepEqual(state.workspaces.map(w=>w.name),['Harness']);
  assert.equal(state.sessions.length,3,'daemon ownership never filters hidden sessions');
  assert.equal(summarizeWorkspaces(groups,sessions).workspaces.find(w=>w.name==='Other').showInMenu,false);
});

test('daemon heartbeat during cleanup retains state and does not consume pending action',async()=>{
  const {channel,advance}=build();
  await channel.poll(sessions);
  const command=await channel.requestStop('stop-workspace',undefined,'Other');
  const pending=await channel.poll(sessions);
  assert.equal(pending.id,command.id);
  advance(4000);
  assert.deepEqual(await channel.heartbeat(sessions),{updated:true});
  assert.equal((await channel.status()).connected,true);
  assert.equal(await channel.poll(sessions),null);
});

test('abandoned processing action reports uncertainty without replay',async()=>{
  const {channel,advance}=build();
  await channel.poll(sessions);
  const command=await channel.requestStop('stop-all');
  await channel.poll(sessions);
  advance(10*60_000+1000);
  const status=await channel.status();
  assert.equal(status.request,null);
  assert.equal(status.lastResult.id,command.id);
  assert.match(status.lastResult.error,/did not confirm completion/);
  assert.equal((await channel.complete(command.id,{ok:true})).ignored,true);
});

test('queue state relays through control storage; non-running entries are removable',async()=>{
  const {channel}=build();
  const queued=[{id:'queued-1',thread_id:'thread-1',state:'QUEUED',attempts:0}];
  await channel.poll(sessions,queued);
  assert.deepEqual((await channel.status()).queue,queued);
  const command=await channel.requestQueueCancel('queued-1');
  assert.deepEqual(await channel.poll(sessions,queued),{id:command.id,action:'queue-cancel',queueId:'queued-1'});
  await channel.complete(command.id,{ok:true,queue_id:'queued-1',state:'CANCELLED'});
  await channel.poll(sessions,[{...queued[0],state:'CHECKING'}]);
  const checking=await channel.requestQueueCancel('queued-1');
  assert.equal((await channel.poll(sessions,[{...queued[0],state:'CHECKING'}])).queueId,'queued-1');
  await channel.complete(checking.id,{ok:true,queue_id:'queued-1',state:'CANCELLED'});
  await channel.poll(sessions,[{...queued[0],state:'SENDING'}]);
  const sending=await channel.requestQueueCancel('queued-1');
  assert.equal((await channel.poll(sessions,[{...queued[0],state:'SENDING'}])).queueId,'queued-1');
  await channel.complete(sending.id,{ok:true,queue_id:'queued-1',skipped:true});
  await channel.poll(sessions,[]);
  assert.deepEqual(await channel.requestQueueCancel('queued-1'),{ok:true,skipped:true});
  assert.equal((await channel.status()).request,null,'stale cancel must not create a command');
});


test('regression: idle and WebHelm management tabs never appear as user Sessions',async()=>{
  const own='chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/helm.html';
  assert.equal(showSessionTab(own+'?workspace=WebHelm&role=idle',own),false);
  assert.equal(showSessionTab(own+'?workspace=WebHelm&role=lease',own),false);
  assert.equal(showSessionTab(own.replace('helm.html','popup.html'),own),false);
  assert.equal(showSessionTab('about:blank',own),false);
  assert.equal(showSessionTab('https://www.motionlex.online/#explore',own),true);
  assert.equal(showSessionTab('chrome-extension://some-other-extension/example.html',own),true);
  const {channel}=build();
  const tabs=new Map([
    [101,{title:'WebHelm · Idle',url:own+'?workspace=WebHelm&role=idle'}],
    [102,{title:'WebHelm',url:own.replace('helm.html','popup.html')}],
    [103,{title:'MotionLex',url:'https://www.motionlex.online/'}],
  ]);
  const chromeApi={runtime:{getURL:()=>own},tabs:{async get(id){return {id,...tabs.get(id)};}},
    windows:{async getLastFocused(){return {id:1}}}};
  const rpc=createControlRpc({control:channel,chromeApi,
    manager:{async list(){return {workspaces:[{name:'WebHelm',initialized:true,poolSize:8,idle:1,leased:3}]};}},
    summarizeWorkspaces,scheduleBadge(){}});
  const rows=[
    {session_id:'idle',workspace:'WebHelm',tabId:101},
    {session_id:'test-popup',workspace:'WebHelm',tabId:102},
    {session_id:'real',workspace:'WebHelm',tabId:103},
  ];
  await channel.poll(rows);
  const result=await rpc('workspace.control.status');
  assert.deepEqual(result.workspaces[0].sessions.map(s=>s.session_id),['real']);
  assert.equal(result.totalSessions,3,'daemon ownership snapshot is unchanged');
  assert.deepEqual(result.sessions,rows,'UI filtering must not mutate daemon Session data');
});

test('credits topup accepts every published catalog price including $1 and rejects unsupported prices',async()=>{
 for(const cents of [100,500,1000,2000]){
  const {channel}=build();
  await channel.poll([]);
  const command=await channel.requestCommerce('credits-topup',cents);
  const pending=await channel.poll([]);
  assert.equal(command.id,pending.id);
  assert.equal(pending.cents,cents);
  assert.equal(pending.action,'credits-topup');
 }
 for(const cents of [0,99,101,250,3000]){
  const {channel}=build();
  await channel.poll([]);
  await assert.rejects(channel.requestCommerce('credits-topup',cents),/Invalid topup amount/);
 }
});

test('pack-remove carries validated identity and completion data without requiring a version',async()=>{
 const {channel}=build();await channel.poll([]);
 await assert.rejects(channel.requestCommerce('pack-remove',undefined,'../bad',undefined,'Official'),/Invalid pack/);
 const cmd=await channel.requestCommerce('pack-remove',undefined,'webhelm-actions',undefined,'Official','youtube');
 const pending=await channel.poll([]);
 assert.equal(pending.action,'pack-remove');assert.equal(pending.slug,'webhelm-actions');assert.equal(pending.registry,'Official');assert.equal(pending.platform,'youtube');
 await channel.complete(cmd.id,{ok:true,data:{removed:true}});
 assert.deepEqual((await channel.status()).lastResult.data,{removed:true});
});

test('local removal is explicit, scoped and rejects Local install or mismatched slug',async()=>{
 const {channel}=build();await channel.poll([]);
 await assert.rejects(channel.requestCommerce('pack-remove',undefined,'fixture',undefined,'Local','../other'),/Invalid platform/);
 await assert.rejects(channel.requestCommerce('pack-remove',undefined,'fixture',undefined,'Local','other'),/Invalid local platform/);
 await assert.rejects(channel.requestCommerce('pack-install',undefined,'fixture','local','Local','fixture'),/Invalid local platform/);
 const cmd=await channel.requestCommerce('pack-remove',undefined,'fixture',undefined,'Local','fixture');
 const pending=await channel.poll([]);
 assert.equal(pending.registry,'Local');assert.equal(pending.platform,'fixture');
 await channel.complete(cmd.id,{ok:true,data:{removed:true}});
 const p=await channel.requestCommerce('pack-remove',undefined,'@fixture/pack',undefined,'Public','fixture');
 assert.equal((await channel.poll([])).platform,'fixture');
 await channel.complete(p.id,{ok:true,data:{removed:true}});
});

test('Session control mailbox does not expose a resume callback',async()=>{
 const {channel}=build();
 await channel.poll(sessions);
 assert.equal(typeof channel.requestResume,'undefined');
});

test('Global HealAgent configuration preserves argv across the control mailbox',async()=>{
 const {channel}=build();await channel.poll([]);
 await assert.rejects(channel.requestCommerce('setup-healagent',undefined,undefined,undefined,undefined,undefined,'codex exec'),/Invalid HealAgent/);
 for(const argv of [['/usr/bin/node','/path with spaces/provider.mjs'],{template:'agent --system "{system_prompt}" "{user_prompt}"',instructions:'custom instructions'},null]){
  const cmd=await channel.requestCommerce('setup-healagent',undefined,undefined,undefined,undefined,undefined,argv);
  assert.deepEqual(await channel.poll([]),{id:cmd.id,action:'setup-healagent',healagent:argv});
  await channel.complete(cmd.id,{ok:true,data:{healagent:argv}});
  assert.deepEqual((await channel.status()).lastResult.data,{healagent:argv});
 }
});

test('Profile deletion is available only for an online idle named Profile',async()=>{
 const {channel,advance}=build();
 await assert.rejects(channel.requestProfileDelete("work"),/not responding/);
 await channel.poll([],[],'default');
 assert.equal((await channel.status()).profile,'default');
 await assert.rejects(channel.requestProfileDelete("default"),/Default Profile/);
 await channel.poll(sessions,[],'work');
 await assert.rejects(channel.requestProfileDelete("work"),/Finish active/);
 await channel.poll([],[{id:'queued'}],'work');
 await assert.rejects(channel.requestProfileDelete("work"),/Finish active/);
 await channel.poll([],[],'work');
 assert.equal((await channel.status()).profile,'work');
 await assert.rejects(channel.requestProfileDelete('other'),/identity changed/);
 const req=await channel.requestProfileDelete("work");
 assert.deepEqual(await channel.poll([],[],'work'),{id:req.id,action:'profile-delete'});
 await channel.complete(req.id,{ok:false,error:'Chrome did not exit'});
 assert.equal((await channel.status()).lastResult.error,'Chrome did not exit');
 advance(8000);await assert.rejects(channel.requestProfileDelete("work"),/not responding/);
});

test('Advance Profile mailbox validates names and carries list, create, delete receipts',async()=>{
 const {channel}=build();await channel.poll([],[],'work');
 for(const name of ['default','../escape','a/b','']){
  await assert.rejects(channel.requestProfile('profiles-create',name),/Invalid named Profile/);
  await assert.rejects(channel.requestProfile('profiles-delete',name),/Invalid named Profile/);
 }
 for(const action of ['profiles-list','profiles-create','profiles-delete']){
  const name=action==='profiles-list'?undefined:'another';
  const req=await channel.requestProfile(action,name);
  assert.deepEqual(await channel.poll([],[],'work'),{id:req.id,action,name});
  const data={current:'work',profiles:[{name:'default'},{name:'work'}]};
  await channel.complete(req.id,{ok:true,data});
  assert.deepEqual((await channel.status()).lastResult.data,data);
 }
});
