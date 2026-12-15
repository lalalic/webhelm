import test from 'node:test';
import assert from 'node:assert/strict';
import {demoUserTab} from '../../runtime/extension/demo-user-tab.mjs';
import {readFile} from 'node:fs/promises';

function harness() {
  let focused=true,windowID=1;
  const tabs=[
    {id:3,windowId:1,groupId:-1,active:true,url:'https://www.youtube.com/watch?v=abcdefghijk',title:'Video'},
    {id:4,windowId:1,groupId:7,active:false,url:'https://x.com/compose/post',title:'Leased Session'},
    {id:5,windowId:2,groupId:8,active:true,url:'https://www.youtube.com/watch?v=zyxwvutsrqp',title:'Another user video'},
    {id:6,windowId:1,groupId:7,active:false,url:'https://www.youtube.com/watch?v=anotherVideo',title:'Agent-owned Tab'},
  ];
  let preparedState={};
  let nextTabId=20;
  const chromeApi={
    storage:{session:{
      get:async key=>({[key]:preparedState[key]}),
      set:async values=>{preparedState={...preparedState,...values}}
    }},
    tabs:{
      get:async id=>({...tabs.find(t=>t.id===id)}),
      query:async filter=>tabs.filter(t=>
        (filter.windowId===undefined||t.windowId===filter.windowId)&&
        (filter.active===undefined||t.active===filter.active)).map(t=>({...t})),
      update:async(id,props)=>{
        const target=tabs.find(t=>t.id===id);
        if(props.active){for(const t of tabs)if(t.windowId===target.windowId)t.active=false}
        Object.assign(target,props);
        return {...target};
      },
      create:async props=>{
        const tab={id:nextTabId++,windowId:props.windowId,groupId:-1,active:true,url:props.url};
        for(const other of tabs)if(other.windowId===tab.windowId)other.active=false;
        tabs.push(tab);return {...tab};
      },
      remove:async id=>{const index=tabs.findIndex(t=>t.id===id);
        if(index>=0)tabs.splice(index,1);
      },
    },
    windows:{
      getLastFocused:async()=>({id:windowID,focused}),
      update:async id=>{windowID=id;focused=true},
    },
    tabGroups:{get:async id=>id===7?{title:'WebHelm'}:{title:'Other'}},
  };
  const manager={
    designCompanionTabIds:new Set(),
    isOwnedTab:tab=>tab.id===6,
    configuredWorkspace:async name=>({entry:name==='WebHelm'?{}:null}),
  };
  const control={status:async()=>({connected:true,sessions:[{session_id:'owner1',tabId:4,tabIds:[4]}]})};
  return {chromeApi,manager,control,tabs,setFocused:value=>focused=value,
    setDisconnected:()=>control.status=async()=>({connected:false,sessions:[]})};
}

test('status reads only focused user Tab and never exposes a managed tab as user',async()=>{
  const deps=harness();
  assert.deepEqual(await demoUserTab(deps,{action:'status'}),{
    focused_user_tab:true,tab_id:3,window_id:1,
    url:'https://www.youtube.com/watch?v=abcdefghijk',title:'Video',chrome_window_focused:true,
  });
  deps.setFocused(false);
  assert.equal((await demoUserTab(deps,{action:'status'})).focused_user_tab,false);
  deps.setFocused(true);
  deps.tabs[0].active=false;deps.tabs[1].active=true;
  assert.equal((await demoUserTab(deps,{action:'status'})).focused_user_tab,false);
});

test('select switches exact existing HTTPS user Tab and verifies actual Chrome focus',async()=>{
  const deps=harness();
  const url='https://www.youtube.com/watch?v=zyxwvutsrqp';
  const result=await demoUserTab(deps,{action:'select',url});
  assert.equal(result.selected,true);
  assert.equal(result.tab_id,5);
  assert.equal(result.physical_screen_unlocked,'CHECK_WITH_NEO_APP_DEMO');
  assert.equal((await demoUserTab(deps,{action:'verify',url})).match,true);
  assert.equal((await demoUserTab(deps,{action:'verify',url:'https://other.test/'})).match,false);
});

test('rejects managed tabs, ambiguous targets, missing URLs and unsafe protocols',async()=>{
  const deps=harness();
  await assert.rejects(demoUserTab(deps,{action:'select',url:'https://x.com/compose/post'}),/managed, leased/);
  await assert.rejects(demoUserTab(deps,{action:'select',url:'https://www.youtube.com/watch?v=anotherVideo'}),/managed, leased/);
  await assert.rejects(demoUserTab(deps,{action:'select',url:'http://example.com/'}),/HTTPS/);
  await assert.rejects(demoUserTab(deps,{action:'select',url:'chrome://settings/'}),/HTTPS/);
  await assert.rejects(demoUserTab(deps,{action:'select',url:'https://no-such-tab.example/'}),/No existing user Tab/);
  deps.tabs.push({...deps.tabs[2],id:20,active:false});
  await assert.rejects(demoUserTab(deps,{action:'select',url:'https://www.youtube.com/watch?v=zyxwvutsrqp'}),/ambiguous/);
  deps.setDisconnected();
  await assert.rejects(demoUserTab(deps,{action:'status'}),/disconnected/);
});


test('prepare/release owns only its new Demo Tab, preserves existing user and Session Tabs',async()=>{
  const deps=harness();
  const url='https://www.youtube.com/watch?v=yQNEKTOL_oA';
  const prepared=await demoUserTab(deps,{action:'prepare',url});
  assert.equal(prepared.prepared,true);
  assert.equal(prepared.reused,false);
  assert.equal((await demoUserTab(deps,{action:'verify',url})).match,true);
  assert.equal(deps.tabs.find(t=>t.id===3).url,'https://www.youtube.com/watch?v=abcdefghijk');
  await assert.rejects(demoUserTab(deps,{action:'release',tabId:3}),/unowned user Tab/);
  await assert.rejects(demoUserTab(deps,{action:'release',tabId:4}),/unowned user Tab/);
  const again=await demoUserTab(deps,{action:'prepare',url});
  assert.equal(again.reused,true);
  assert.equal(again.tab_id,prepared.tab_id);
  const result=await demoUserTab(deps,{action:'release',tabId:prepared.tab_id});
  assert.equal(result.closed,true);
  assert.equal(deps.tabs.some(t=>t.id===prepared.tab_id),false);
  assert.equal(deps.tabs.some(t=>t.id===3),true);
  assert.equal(deps.tabs.some(t=>t.id===4),true);
  await assert.rejects(demoUserTab(deps,{action:'release',tabId:prepared.tab_id}),/unowned/);
});

test('release refuses to close a Demo Tab navigated by user, even if owned',async()=>{
  const deps=harness();
  const tab=await demoUserTab(deps,{action:'prepare',url:'https://www.youtube.com/watch?v=yQNEKTOL_oA'});
  const actual=deps.tabs.find(t=>t.id===tab.tab_id);
  actual.url='https://example.com/user-navigation';
  await assert.rejects(demoUserTab(deps,{action:'release',tabId:tab.tab_id}),/changed identity/);
  assert.ok(deps.tabs.some(t=>t.id===tab.tab_id));
});

test('explicit Demo prepare focuses managed Chrome only for owned user Tab when another app is foreground',async()=>{
  const deps=harness();
  deps.setFocused(false);
  const before=await demoUserTab(deps,{action:'status'});
  assert.equal(before.chrome_window_focused,false);
  const prepared=await demoUserTab(deps,{action:'prepare',
    url:'https://www.youtube.com/watch?v=yQNEKTOL_oA&t=6s'});
  assert.equal(prepared.prepared,true);
  assert.equal(prepared.reused,false);
  assert.equal((await demoUserTab(deps,{action:'status'})).chrome_window_focused,true);
  assert.equal((await demoUserTab(deps,{action:'verify',
    url:'https://www.youtube.com/watch?v=yQNEKTOL_oA&t=6s'})).match,true);
  const result=await demoUserTab(deps,{action:'release',tabId:prepared.tab_id});
  assert.equal(result.closed,true);
  assert.equal(deps.tabs.find(t=>t.id===3).url,'https://www.youtube.com/watch?v=abcdefghijk');
});

test('prepare from a leased active Tab creates only an owned ordinary Demo Tab and rejects disconnected Extension',async()=>{
  const deps=harness();
  deps.tabs[0].active=false;
  deps.tabs[1].active=true;
  const prepared=await demoUserTab(deps,{action:'prepare',url:'https://www.youtube.com/watch?v=yQNEKTOL_oA'});
  assert.equal(prepared.prepared,true);
  assert.equal(prepared.reused,false);
  assert.equal(deps.tabs.find(t=>t.id===4).url,'https://x.com/compose/post');
  assert.equal(deps.tabs.find(t=>t.id===4).active,false);
  await demoUserTab(deps,{action:'release',tabId:prepared.tab_id});
  deps.setDisconnected();
  await assert.rejects(demoUserTab(deps,{action:'prepare',url:'https://www.youtube.com/watch?v=yQNEKTOL_oA'}),/disconnected/);
});


test('daemon forwards exact task-owned tab ID to Extension for release',async()=>{
  const daemon=await readFile(new URL('../../runtime/node-daemon.mjs',import.meta.url),'utf8');
  assert.match(daemon,/case'demo-user-tab':return extensionCall\(null,'workspace\.control\.demo\.userTab',\{action:req\.action,url:req\.url,tabId:req\.tabId\}\)/);
});
