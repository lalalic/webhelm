import test from 'node:test';
import assert from 'node:assert/strict';
import {DesignMode} from '../../runtime/extension/design-mode.mjs';
import {WorkspaceManager} from '../../runtime/extension/workspace-manager.mjs';
import {summarizeWorkspaces} from '../../runtime/extension/workspace-summary.mjs';
import {createControlRpc} from '../../runtime/extension/control-rpc.mjs';

function mockChrome({crossWindow=false,chatUrl='https://chatgpt.com/c/6b01e2f1-d7f4-83e9-a409-bcef3a6ef801'}={}) {
  let splitId=91, nextId=200;
  const groups=new Map([
    [6,{id:6,windowId:1,title:'WebHelm',color:'blue',collapsed:true}],
    [9,{id:9,windowId:crossWindow?2:1,title:'Chats',color:'green',collapsed:false}],
  ]);
  const tabs=[
    {id:10,index:0,windowId:1,groupId:6,pinned:false,
      url:'https://www.motionlex.online/',title:'MotionLex',lastAccessed:20,splitViewId:-1},
    {id:11,index:crossWindow?0:1,windowId:crossWindow?2:1,groupId:9,pinned:false,
      url:chatUrl,title:'Current Chat',lastAccessed:100,splitViewId:-1},
    {id:12,index:crossWindow?1:2,windowId:crossWindow?2:1,groupId:-1,pinned:false,
      url:'https://example.com/',title:'Other',lastAccessed:10,splitViewId:-1},
  ];
  let lastSplitCalls=0, focusedWindow=crossWindow?2:1;
  tabs.find(t=>t.id===11).active=true;
  const methods={
    query:async(query={})=>tabs.filter(t=>
      (query.groupId===undefined||t.groupId===query.groupId) &&
      (query.windowId===undefined||t.windowId===query.windowId) &&
      (query.active===undefined||Boolean(t.active)===query.active)).map(t=>({...t})),
    get:async(id)=>{const t=tabs.find(x=>x.id===id);if(!t)throw Error('No tab with id: '+id);return {...t}},
    create:async(props)=>{const t={id:nextId++,index:tabs.length,windowId:props.windowId??1,groupId:-1,pinned:false,url:props.url,splitViewId:-1};tabs.push(t);return {...t}},
    move:async(id,p)=>{const t=tabs.find(x=>x.id===id);t.windowId=p.windowId??t.windowId;t.index=p.index;return {...t}},
    group:async({groupId,tabIds})=>{
      const id=groupId??nextId++;if(!groups.has(id))groups.set(id,{id,windowId:tabs.find(x=>x.id===tabIds[0]).windowId,title:'',color:'grey',collapsed:false});
      for(const tabId of tabIds)tabs.find(x=>x.id===tabId).groupId=id;
      return id;
    },
    ungroup:async(ids)=>{for(const id of ids)tabs.find(x=>x.id===id).groupId=-1},
    update:async(id,props)=>{
      const current=tabs.find(x=>x.id===id);
      if(props.active) for(const t of tabs)if(t.windowId===current.windowId)t.active=false;
      Object.assign(current,props);
    },
    createSplit:async([left,right])=>{
      const a=tabs.find(t=>t.id===left),b=tabs.find(t=>t.id===right);
      assert.equal(a.windowId,b.windowId);assert.equal(a.groupId,b.groupId);assert.equal(a.index+1,b.index);
      a.splitViewId=splitId;b.splitViewId=splitId;lastSplitCalls++;return splitId;
    },
    unsplit:async(id)=>{for(const t of tabs)if(t.splitViewId===id)t.splitViewId=-1},
    remove:async(id)=>{const i=tabs.findIndex(t=>t.id===id);if(i>=0)tabs.splice(i,1)},
  };
  const sessionState={},localState={};
  const chrome={
    tabs:methods,tabGroups:{
      get:async(id)=>{if(!groups.has(id))throw Error('No group');return {...groups.get(id)}},
      update:async(id,p)=>Object.assign(groups.get(id),p),
    },
    windows:{
      get:async(id)=>({id}),
      getLastFocused:async()=>({id:focusedWindow,focused:focusedWindow>=0}),
      update:async(id)=>{focusedWindow=id;},
    },
    storage:{
      session:{get:async key=>({[key]:sessionState[key]}),set:async x=>Object.assign(sessionState,x)},
      local:{get:async key=>({[key]:localState[key]}),set:async x=>Object.assign(localState,x)},
    },
    runtime:{getURL:path=>'chrome-extension://abcdefghijklmnop/'+path},
  };
  const manager=new WorkspaceManager(chrome);
  manager.configuredWorkspace=async name=>({entry:name==='WebHelm'?{poolSize:8}:null});
  let daemonSessions=[{session_id:'s1',tabId:10,tabIds:[10],workspace:'WebHelm'}];
  const control={status:async()=>({connected:true,sessions:daemonSessions}),
    setSessions:sessions=>{daemonSessions=sessions;}};
  return {chrome,manager,control,tabs,groups,sessionState,localState,splitCalls:()=>lastSplitCalls,
    setFocused(value){focusedWindow=value?1:-1;},
    activate(id) {
      const tab=tabs.find(t=>t.id===id);
      for(const t of tabs)if(t.windowId===tab.windowId)t.active=false;
      tab.active=true;focusedWindow=tab.windowId;
    }};
}

test('Design Mode splits existing tabs and restores exactly the same user tab',async()=>{
  const m=mockChrome();
  const mode=new DesignMode(m.chrome,m.manager,m.control);
  await mode.ready;
  const result=await mode.toggle('s1',11);
  assert.equal(result.active,true);
  assert.equal(result.tab2_id,11);
  assert.equal(m.splitCalls(),1);
  assert.equal(m.tabs.find(t=>t.id===11).splitViewId,91);
  assert.deepEqual(m.manager.classify('WebHelm',await m.chrome.tabs.query({groupId:6})).leased.map(t=>t.id),[10]);
  assert.equal(m.manager.poolTabCount(await m.chrome.tabs.query({groupId:6})),1);
  assert.equal(m.groups.get(6).collapsed,false);
  assert.equal(mode.activeSessionIds().length,1);
  assert.equal((await mode.toggle('s1',11)).restored,true);
  assert.equal(m.tabs.find(t=>t.id===11).groupId,9);
  assert.equal(m.tabs.find(t=>t.id===11).splitViewId,-1);
  assert.equal(m.manager.designCompanionTabIds.size,0);
  assert.equal(m.groups.get(6).collapsed,true);
});

test('cross-window thread moves to Session window and back',async()=>{
  const m=mockChrome({crossWindow:true});
  const mode=new DesignMode(m.chrome,m.manager,m.control);
  await mode.ready;
  await mode.toggle('s1',11);
  assert.equal(m.tabs.find(t=>t.id===11).windowId,1);
  await mode.toggle('s1',11);
  assert.equal(m.tabs.find(t=>t.id===11).windowId,2);
});

test('explicit companion tab is required and never synthesized',async()=>{
  const m=mockChrome({chatUrl:'https://chatgpt.com/'});
  const mode=new DesignMode(m.chrome,m.manager,m.control);
  await assert.rejects(()=>mode.toggle('s1'),/Explicit companion Chrome Tab ID/);
  assert.equal(m.splitCalls(),0);
  const result=await mode.enableSession('s1',11);
  assert.equal(result.tab2_id,11,'any existing user tab is allowed, not only a ChatGPT thread');
  await mode.closeSession('s1');
});

test('reloaded Extension recovers the original layout from durable local state',async()=>{
  const m=mockChrome();
  const first=new DesignMode(m.chrome,m.manager,m.control);
  await first.toggle('s1',11);
  // Unpacked Extension reloads clear storage.session, unlike storage.local.
  for (const key of Object.keys(m.sessionState)) delete m.sessionState[key];
  assert.ok(m.localState['webhelm.design-mode.v1'].s1.original);
  const replacementManager=new WorkspaceManager(m.chrome);
  const replacement=new DesignMode(m.chrome,replacementManager,m.control);
  await replacement.ready;
  assert.equal(replacement.activeSessionIds()[0],'s1');
  assert.equal(replacementManager.designCompanionTabIds.has(11),true);
  await replacement.toggle('s1',11);
  assert.equal(m.tabs.find(t=>t.id===11).groupId,9);
});

test('design state is per Session, not a global Chrome mode',async()=>{
  const m=mockChrome();
  const mode=new DesignMode(m.chrome,m.manager,m.control);
  await mode.toggle('s1',11);
  assert.equal(mode.hasSession('s1'),true);
  assert.equal(mode.hasSession('unrelated'),false);
  await mode.toggle('s1',11);
});

test('agent resolves active tab before switching and can resolve exact URL',async()=>{
  const m=mockChrome();
  const mode=new DesignMode(m.chrome,m.manager,m.control);
  assert.equal((await mode.resolveTab({active:true})).tab_id,11);
  assert.equal((await mode.resolveTab({sessionId:'s1'})).tab_id,10);
  const url=m.tabs.find(t=>t.id===11).url;
  assert.equal((await mode.resolveTab({url})).tab_id,11);
  m.activate(12);
  assert.equal((await mode.resolveTab({active:true})).tab_id,12);
  assert.equal((await mode.resolveTab({url})).tab_id,11,'exact URL survives tab switching');
});

test('delayed binding uses the exact requested tab, not the active tab',async()=>{
  const m=mockChrome();
  const mode=new DesignMode(m.chrome,m.manager,m.control);
  m.activate(12);
  const result=await mode.enableSession('s1',11);
  assert.equal(result.tab2_id,11);
  assert.equal(m.splitCalls(),1);
  await mode.closeSession('s1');
});

test('exit remains available when another tab becomes active',async()=>{
  const m=mockChrome();
  const mode=new DesignMode(m.chrome,m.manager,m.control);
  await mode.enableSession('s1',11);
  m.activate(12);
  assert.equal((await mode.closeSession('s1')).restored,true);
  assert.equal(m.tabs.find(t=>t.id===11).splitViewId,-1);
});


test('legacy session-only records migrate to durable local storage',async()=>{
  const m=mockChrome();
  const first=new DesignMode(m.chrome,m.manager,m.control);
  await first.toggle('s1',11);
  const key='webhelm.design-mode.v1';
  m.sessionState[key]=structuredClone(m.localState[key]);
  delete m.localState[key];
  const next=new DesignMode(m.chrome,new WorkspaceManager(m.chrome),m.control);
  await next.ready;
  assert.equal(next.hasSession('s1'),true);
  assert.ok(m.localState[key].s1.original);
  await next.toggle('s1',11);
  assert.equal(m.tabs.find(t=>t.id===11).groupId,9);
});

test('adopts an intact orphan Split View after Extension reload without opening a new one',async()=>{
  const m=mockChrome();
  const agent=m.tabs.find(t=>t.id===10), chat=m.tabs.find(t=>t.id===11);
  chat.groupId=agent.groupId;
  chat.splitViewId=227;
  agent.splitViewId=227;
  const mode=new DesignMode(m.chrome,m.manager,m.control);
  await mode.reconcile();
  assert.equal(mode.hasSession('s1'),true);
  assert.equal(mode.activeSessionIds()[0],'s1');
  assert.equal(m.manager.designCompanionTabIds.has(chat.id),true);
  assert.equal(mode.records.get('s1').adopted,true);
  assert.equal(m.splitCalls(),0,'must reuse existing Chrome Split View');
  await mode.toggle('s1',11);
  assert.equal(agent.splitViewId,-1);
  assert.equal(chat.splitViewId,-1);
  assert.equal(chat.groupId,-1,'untracked ChatGPT tab leaves WebHelm Group safely');
  assert.equal(chat.id,11,'existing tab identity preserved');
  assert.equal(m.manager.designCompanionTabIds.size,0);
});

test('when daemon GC removes a Session, split pair unsplits and restores its tab',async()=>{
  const m=mockChrome();
  const mode=new DesignMode(m.chrome,m.manager,m.control);
  await mode.toggle('s1',11);
  m.control.setSessions([]);
  await mode.reconcile();
  assert.equal(mode.hasSession('s1'),false);
  assert.equal(m.tabs.find(t=>t.id===11).groupId,9);
  assert.equal(m.tabs.find(t=>t.id===11).splitViewId,-1);
  assert.equal(Object.keys(m.localState['webhelm.design-mode.v1']).length,0);
});

test('manual Chrome Unsplit resets Design Mode instead of displaying stale Exit button',async()=>{
  const m=mockChrome();
  const mode=new DesignMode(m.chrome,m.manager,m.control);
  await mode.toggle('s1',11);
  await m.chrome.tabs.unsplit(91);
  await mode.reconcile();
  assert.equal(mode.hasSession('s1'),false);
  assert.equal(m.tabs.find(t=>t.id===11).groupId,9);
});


test('popup status recognizes a pre-existing Split View after state loss',async()=>{
  const m=mockChrome();
  const agent=m.tabs.find(t=>t.id===10), chat=m.tabs.find(t=>t.id===11);
  agent.splitViewId=chat.splitViewId=301;
  chat.groupId=agent.groupId;
  const design=new DesignMode(m.chrome,m.manager,m.control);
  const rpc=createControlRpc({control:m.control,design,chromeApi:m.chrome,
    manager:{async list(){return {workspaces:[{name:'WebHelm',initialized:true,poolSize:8,idle:0,leased:1}]};}},
    summarizeWorkspaces,scheduleBadge(){}});
  const state=await rpc('workspace.control.status');
  assert.equal(state.workspaces[0].sessions[0].designActive,true);
  assert.equal(m.splitCalls(),0);
  assert.equal(m.localState['webhelm.design-mode.v1'].s1.adopted,true);
});

test('Design Mode refuses to bind two ordinary tabs without a leased Session',async()=>{
 const m=mockChrome(),mode=new DesignMode(m.chrome,m.manager,m.control);
 await assert.rejects(()=>mode.bindSession('nonexistent',11),/active leased WebHelm Session/);
 await assert.rejects(()=>mode.bindSession('',11),/live Session ID/);
 assert.equal(typeof mode.bindTabs,'undefined','generic Tab-to-Tab binding must not exist');
 assert.equal(m.splitCalls(),0);
 assert.deepEqual(mode.bindings(),[]);
});

test('explicit tabs detect a Session owner and release on Session stop',async()=>{
 const m=mockChrome(),mode=new DesignMode(m.chrome,m.manager,m.control);
 const result=await mode.bindSession('s1',11);
 assert.equal(result.binding_id,'s1');
 assert.deepEqual(mode.activeSessionIds(),['s1']);
 const duplicate=await mode.bindSession('s1',11);
 assert.equal(duplicate.alreadyActive,true);
 await assert.rejects(()=>mode.bindSession('s1',12),/already belongs/);
 m.control.setSessions([]);
 await mode.reconcile();
 assert.equal(m.tabs.find(t=>t.id===11).groupId,9);
 assert.deepEqual(mode.bindings(),[]);
});

test('unknown tab identity and ambiguous exact URLs are rejected',async()=>{
 const m=mockChrome(),mode=new DesignMode(m.chrome,m.manager,m.control);
 await assert.rejects(()=>mode.resolveTab({url:'https://none.invalid/'}),/not found/);
 m.tabs.push({...m.tabs.find(t=>t.id===11),id:85});
 await assert.rejects(()=>mode.resolveTab({url:m.tabs.find(t=>t.id===11).url}),/ambiguous/);
 await assert.rejects(()=>mode.bindSession('s1',10),/itself/);
 await assert.rejects(()=>mode.bindSession('nonexistent',11),/active leased WebHelm Session/);
});

test('exact companion URL protects against tab navigation before binding',async()=>{
 const m=mockChrome(),mode=new DesignMode(m.chrome,m.manager,m.control);
 const threadUrl=m.tabs.find(t=>t.id===11).url;
 assert.equal((await mode.bindSession('s1',11,threadUrl)).tab2_id,11);
 await mode.unbind('s1');
 m.tabs.find(t=>t.id===11).url='https://another.example/page';
 await assert.rejects(()=>mode.bindSession('s1',11,threadUrl),/navigated since identity/);
 assert.equal(m.splitCalls(),1,'no new split is created for a changed URL');
 assert.equal(mode.bindings().length,0);
});

test('Session-only binding recovers after Extension reload and manual unsplit',async()=>{
 const m=mockChrome();
 const first=new DesignMode(m.chrome,m.manager,m.control);
 const result=await first.bindSession('s1',11);
 const manager=new WorkspaceManager(m.chrome);
 const reloaded=new DesignMode(m.chrome,manager,m.control);
 await reloaded.ready;
 assert.equal(reloaded.bindings().length,1);
 assert.equal(manager.designCompanionTabIds.has(11),true);
 await m.chrome.tabs.unsplit(91);
 await reloaded.reconcile();
 assert.equal(reloaded.bindings().length,0);
 assert.equal(m.tabs.find(t=>t.id===11).groupId,9);
 assert.equal(await reloaded.unbind(result.binding_id).then(x=>x.active),false);
});

test('Session-only binding refuses leased/idle WebHelm tabs as the companion',async()=>{
 const m=mockChrome(),mode=new DesignMode(m.chrome,m.manager,m.control);
 const idle={...m.tabs.find(t=>t.id===12),id:55,groupId:6};
 m.tabs.push(idle);
 await assert.rejects(()=>mode.bindSession('s1',55),/managed by WebHelm/);
 await assert.rejects(()=>mode.bindSession('s1',10),/itself/);
 assert.equal(m.splitCalls(),0);
 assert.deepEqual(mode.bindings(),[]);
});

test('a Session whose tab has left the configured managed group cannot bind',async()=>{
 const m=mockChrome(),mode=new DesignMode(m.chrome,m.manager,m.control);
 m.tabs.find(t=>t.id===10).groupId=9;
 await assert.rejects(()=>mode.bindSession('s1',11),/managed group/);
 assert.equal(m.splitCalls(),0);
});

test('interactive enter binds the actual active user Tab without any provider lookup',async()=>{
 const m=mockChrome();
 const mode=new DesignMode(m.chrome,m.manager,m.control);
 m.activate(12);
 const pair=await mode.enter('s1');
 assert.equal(pair.tab1_id,10);
 assert.equal(pair.tab2_id,12);
 assert.equal((await mode.status('s1')).active,true);
 assert.equal((await mode.enter('s1')).alreadyActive,true);
 assert.equal((await mode.exit('s1')).restored,true);
 assert.equal((await mode.status('s1')).active,false);
 assert.equal((await mode.exit('s1')).active,false);
 assert.equal(m.tabs.find(t=>t.id===12).groupId,-1);
 assert.equal(m.splitCalls(),1);
});

test('interactive enter never guesses when no Chrome window is focused',async()=>{
 const m=mockChrome();
 const mode=new DesignMode(m.chrome,m.manager,m.control);
 m.setFocused(false);
 await assert.rejects(()=>mode.enter('s1'),/No focused browser Tab/);
 assert.equal(m.splitCalls(),0);
});

test('interactive enter rejects a managed active Tab without stealing its lease',async()=>{
 const m=mockChrome();
 const mode=new DesignMode(m.chrome,m.manager,m.control);
 m.activate(10);
 await assert.rejects(()=>mode.enter('s1'),/itself/);
 assert.equal(m.splitCalls(),0);
 assert.equal(mode.bindings().length,0);
});

test('Extension toolbar Exit is available without activating a tab',async()=>{
 const m=mockChrome(),mode=new DesignMode(m.chrome,m.manager,m.control);
 const rpc=createControlRpc({
   control:m.control,manager:m.manager,design:mode,
   summarizeWorkspaces,scheduleBadge(){},chromeApi:m.chrome,
 });
 assert.equal((await rpc('workspace.control.design.status',{sessionId:'s1'})).active,false);
 m.activate(11);
 await mode.enter('s1');
 m.activate(12);
 assert.equal((await rpc('workspace.control.design.exit',{sessionId:'s1'})).restored,true);
 assert.equal((await rpc('workspace.control.design.status',{sessionId:'s1'})).active,false);
 assert.equal(m.tabs.find(t=>t.id===11).groupId,9);
});

test('Exit restores the user Tab after a grown WebHelm group, not inside or left of it',async()=>{
  const m=mockChrome(),mode=new DesignMode(m.chrome,m.manager,m.control);
  const chat=m.tabs.find(t=>t.id===11);
  chat.groupId=-1;
  await mode.enter('s1');
  // Real Chrome reindexes the entire strip as pool Tabs are inserted.
  m.tabs.push({...m.tabs[0],id:41,index:2,splitViewId:-1});
  m.tabs.push({...m.tabs[0],id:42,index:3,splitViewId:-1});
  m.tabs.find(t=>t.id===12).index=4;
  // Simulate Chrome moving the companion to the left on ungroup, and
  // rejecting an ordinary Tab move into the middle of a group.
  m.chrome.tabs.ungroup=async ids=>{
    for(const id of ids){
      const tab=m.tabs.find(t=>t.id===id), old=tab.index;
      for(const t of m.tabs)if(t.id!==id&&t.index<old)t.index++;
      tab.index=0;tab.groupId=-1;
    }
  };
  m.chrome.tabs.move=async(id,{index})=>{
    const tab=m.tabs.find(t=>t.id===id);
    const others=m.tabs.filter(t=>t.id!==id).sort((a,b)=>a.index-b.index);
    if(index>0&&index<others.length&&others[index-1].groupId>=0&&
       others[index-1].groupId===others[index].groupId)return {...tab};
    others.splice(index,0,tab);
    others.forEach((t,i)=>t.index=i);
    return {...tab};
  };
  assert.equal((await mode.exit('s1')).restored,true);
  assert.deepEqual(m.tabs.slice().sort((a,b)=>a.index-b.index).map(t=>t.id),[10,41,42,11,12]);
  assert.equal(chat.groupId,-1);
});
