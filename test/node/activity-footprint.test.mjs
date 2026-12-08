import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createActivityFootprint,isManagedActivityTab} from '../../runtime/extension/activity-footprint.mjs';
import {writeFootprint,readFootprint,readNodeFootprints,FRESH_MS} from '../../runtime/footprint.mjs';

function extensionFixture(){
 let now=200000,focused=true,chosen='https://chatgpt.com/c/1234-abcd',idle='active';
 const store={},groups=new Map([[7,'WebHelm'],[8,'Personal'],[9,'MyGroup']]);
 const tabs=new Map([[1,{id:1,windowId:1,groupId:-1,active:true,url:chosen}]]);
 const manager={
   ownedTabIds:new Set(),designCompanionTabIds:new Set(),designActiveGroupIds:new Set(),
   isOwnedTab(tab){return this.ownedTabIds.has(tab.id);},
   async configuredWorkspace(name){return {entry:name==='WebHelm'||name==='Personal'?{poolSize:8}:null};},
 };
 const chrome={
   runtime:{id:'extension'},
   storage:{session:{get:async key=>({[key]:store[key]}),set:async value=>Object.assign(store,value)}},
   windows:{get:async()=>({focused}),getLastFocused:async()=>({id:1,focused})},
   tabs:{query:async()=>[{...tabs.get(1),url:chosen}],createSplit:()=>{}},
   tabGroups:{get:async id=>({id,title:groups.get(id)})},
   idle:{queryState:async()=>idle},
 };
 const managed=tab=>isManagedActivityTab(tab,manager,chrome);
 const activity=createActivityFootprint(chrome,()=>now,managed);
 const sender=()=>({id:'extension',frameId:0,tab:{...tabs.get(1),url:chosen}});
 return {activity,chrome,manager,store,sender,tabs,
  setNow:v=>now=v,setFocused:v=>focused=v,setUrl:v=>chosen=v,setIdle:v=>idle=v};
}

test('Extension limits DOM listeners to ChatGPT and uses native idle permission',()=>{
  const manifest=JSON.parse(fs.readFileSync(new URL('../../runtime/extension/manifest.json',import.meta.url),'utf8'));
  assert.ok(manifest.permissions.includes('idle'));
  assert.deepEqual(manifest.content_scripts.map(item=>item.matches),[
    ['https://chatgpt.com/*','https://chat.openai.com/*']
  ]);
  assert.ok(!manifest.content_scripts.some(item=>item.matches.some(match=>match.includes('*/*'))));
});

test('browser idle and focus observe activity outside ChatGPT while preserving prior thread',async()=>{
 const f=extensionFixture();
 assert.equal(await f.activity.record(f.sender()),true);
 assert.equal((await f.activity.snapshot()).last_chatgpt_at,200000);
 f.setNow(220000);f.setUrl('https://figma.com/');
 const view=await f.activity.snapshot();
 assert.equal(view.active_chatgpt,false);
 assert.equal(view.last_activity_at,220000,'native Chrome idle updates activity on non-ChatGPT tabs');
 assert.equal(view.last_chatgpt_at,200000,'previous ChatGPT thread remains saved in extension');
 assert.equal(f.store['webhelm.browser-activity.v1'].last_chatgpt_tab_id,1);
 f.setNow(240000);f.setIdle('idle');
 assert.equal((await f.activity.snapshot()).last_activity_at,220000,'idle OS does not generate activity');
 f.setNow(260000);f.setIdle('active');f.setFocused(false);
 assert.equal((await f.activity.snapshot()).last_activity_at,220000,'unfocused Chrome does not generate activity');
});

test('managed groups are excluded in full, whether leased or idle',async()=>{
 const f=extensionFixture();
 const original=f.sender();
 f.tabs.get(1).groupId=7;
 assert.equal(await f.activity.record({...original,tab:{...original.tab,groupId:7}}),false);
 assert.equal((await f.activity.snapshot()).last_activity_at,null);
 for(const groupId of [8,7]){
   f.tabs.get(1).groupId=groupId;
   assert.equal(await f.activity.snapshot().then(x=>x.window_focused),false);
 }
 f.tabs.get(1).groupId=9;f.setNow(230000);
 assert.equal((await f.activity.snapshot()).last_activity_at,230000,'unmanaged user groups still count');
 f.manager.designCompanionTabIds.add(1);f.setNow(250000);
 assert.equal((await f.activity.snapshot()).last_activity_at,230000,'Design companion excluded');
 f.manager.designCompanionTabIds.delete(1);f.manager.designActiveGroupIds.add(9);f.setNow(270000);
 assert.equal((await f.activity.snapshot()).last_activity_at,230000,'Design group excluded');
 f.manager.designActiveGroupIds.clear();f.manager.ownedTabIds.add(1);f.setNow(290000);
 assert.equal((await f.activity.snapshot()).last_activity_at,230000,'leased ungrouped tab excluded');
});

test('sampling is bounded and footprint updates do not include browser data',async()=>{
 const f=extensionFixture();let queries=0;
 f.chrome.idle.queryState=async()=>{queries++;return 'active'};
 f.setUrl('https://example.com/secret');
 f.setNow(200000);const first=await f.activity.snapshot();
 assert.equal(first.last_activity_at,200000);
 for(let tick=200001;tick<210000;tick+=1000){f.setNow(tick);await f.activity.snapshot()}
 assert.equal(queries,1,'native idle state is sampled, not polled on every control request');
 assert.deepEqual(Object.keys(first).sort(),[
   'active_chatgpt','design_supported','last_activity_at','last_chatgpt_at','schema','window_focused',
 ].sort());
});

test('footprint stays a tiny atomic private file, refreshes at 30s, and expires',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-footprint-'));
 try{
   const file=path.join(root,'footprint.json');
   const at=200000;
   const value={schema:1,window_focused:true,active_chatgpt:false,last_activity_at:at-1000,last_chatgpt_at:null,design_supported:true};
   assert.equal(readFootprint(root,at).stale,true);
   writeFootprint(value,root,at);
   const first=fs.statSync(file);
   assert.equal(first.mode&0o777,0o600);
   assert.ok(first.size<512);
   writeFootprint({...value,last_activity_at:at+4000},root,at+5000);
   assert.equal(readFootprint(root,at+5000).last_activity_at,at-1000,'same state is coalesced');
   writeFootprint({...value,window_focused:false},root,at+6000);
   assert.equal(readFootprint(root,at+6000).window_focused,false,'focus change writes immediately');
   writeFootprint({...value,last_activity_at:at+39000,window_focused:false},root,at+40000);
   assert.equal(readFootprint(root,at+40000).last_activity_at,at+39000);
   assert.equal(readFootprint(root,at+FRESH_MS+41000).stale,true);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('node footprint enumerates configured Profiles without creating a daemon',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-profiles-'));
 try{
  const first=path.join(root,'default'),second=path.join(root,'office'),third=path.join(root,'other');
  const at=400000;
  const footprint=(at,active)=>({schema:1,window_focused:active,active_chatgpt:false,
    last_activity_at:at-1000,last_chatgpt_at:null,design_supported:true});
  writeFootprint(footprint(at,false),first,at);
  writeFootprint(footprint(at,true),second,at);
  writeFootprint(footprint(at-60000,false),third,at-60000);
  const profiles=[
   {name:'default',local:first,daemon_lock_live:true},
   {name:'office',local:second,daemon_lock_live:true},
   {name:'other',local:third,daemon_lock_live:false},
   {name:'empty',local:path.join(root,'empty'),daemon_lock_live:false},
  ];
  const result=readNodeFootprints(profiles,at);
  assert.equal(result.schema,2);
  assert.deepEqual(result.profiles.map(p=>p.profile),['default','office','other','empty']);
  assert.deepEqual(result.profiles.map(p=>p.stale),[false,false,true,true]);
  assert.ok(!('local' in result.profiles[1]));
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
