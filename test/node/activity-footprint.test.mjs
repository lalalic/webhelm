import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createActivityFootprint} from '../../runtime/extension/activity-footprint.mjs';
import {writeFootprint,readFootprint,readNodeFootprints,FRESH_MS} from '../../runtime/footprint.mjs';

test('Real activity across browser tabs determines node, not the current ChatGPT tab',async()=>{
 let now=200000,focused=true,chosen='https://chatgpt.com/c/1234-abcd',leased=false;
 const store={};
 const chrome={
   runtime:{id:'webhelm-extension'},
   storage:{session:{
     get:async key=>({[key]:store[key]}),
     set:async value=>Object.assign(store,value),
   }},
   windows:{get:async()=>({focused}),getLastFocused:async()=>({id:1,focused})},
   tabs:{query:async()=>[{id:7,active:true,url:chosen}],createSplit:()=>{}},
 };
 const activity=createActivityFootprint(chrome,()=>now,async()=>leased);
 const sender=url=>({id:'webhelm-extension',frameId:0,tab:{id:7,windowId:1,active:true,url}});
 assert.equal(await activity.record({...sender(chosen),id:'other-extension'}),false);
 assert.equal(await activity.record({...sender(chosen),tab:{...sender(chosen).tab,active:false}}),false);
 assert.equal(await activity.record(sender(chosen)),true);
 assert.equal((await activity.snapshot()).last_chatgpt_at,200000);
 assert.equal((await activity.snapshot()).last_activity_at,200000);
 assert.equal(store['webhelm.browser-activity.v1'].last_chatgpt_tab_id,7);
 now+=5000; chosen='https://www.figma.com/';
 assert.equal(await activity.record(sender(chosen)),true);
 const view=await activity.snapshot();
 assert.equal(view.active_chatgpt,false,'current active tab is no longer ChatGPT');
 assert.equal(view.last_activity_at,205000,'the machine still receives activity');
 assert.equal(view.last_chatgpt_at,200000,'the earlier chat association is preserved');
 assert.equal(store['webhelm.browser-activity.v1'].last_chatgpt_thread_id,'1234-abcd');
 assert.equal('thread_id' in view,false,'thread identifier stays local to Extension, not in node footprint');
 leased=true; now+=5000;
 assert.equal(await activity.record(sender(chosen)),false,'automation-leased tabs do not masquerade as user activity');
 leased=false; focused=false;
 assert.equal(await activity.record(sender(chosen)),false,'unfocused windows do not masquerade as user activity');
});

test('Daemon footprint is private, atomic, offline-readable and expires',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-footprint-'));
 try{
   const at=200000,fp={schema:1,window_focused:true,active_chatgpt:true,
     last_activity_at:199000,last_chatgpt_at:198000,design_supported:true};
   assert.equal(readFootprint(dir,at).stale,true);
   writeFootprint(fp,dir,at);
   assert.equal(fs.statSync(path.join(dir,'footprint.json')).mode&0o777,0o600);
   assert.equal(readFootprint(dir,at+1500).last_activity_at,199000);
   assert.equal(readFootprint(dir,at+FRESH_MS+10).stale,true);
   writeFootprint({...fp,last_activity_at:at+1},dir,at);
   assert.equal(readFootprint(dir,at).last_activity_at,null);
   assert.equal(readFootprint(dir,at).last_chatgpt_at,198000);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('node footprint enumerates all Profiles, including offline and stale, without starting them',()=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-profile-footprint-'));
 try{
  const first=path.join(base,'default'),second=path.join(base,'office'),third=path.join(base,'other');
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
   {name:'empty',local:path.join(base,'empty'),daemon_lock_live:false},
  ];
  const result=readNodeFootprints(profiles,at);
  assert.equal(result.schema,2);
  assert.deepEqual(result.profiles.map(p=>p.profile),['default','office','other','empty']);
  assert.deepEqual(result.profiles.map(p=>p.daemon_running),[true,true,false,false]);
  assert.deepEqual(result.profiles.map(p=>p.stale),[false,false,true,true]);
  assert.equal(result.profiles[1].last_activity_at,at-1000);
  assert.ok(!('local' in result.profiles[1]),'do not expose profile paths');
 }finally{fs.rmSync(base,{recursive:true,force:true});}
});
