import test from 'node:test';
import assert from 'node:assert/strict';
import {createBrowserHelpers} from '../../runtime/core/browser/helpers.mjs';
function harness({nativeVisible=true}={}){
  const calls=[];
  const factory=createBrowserHelpers({
    evaluate:async(_s,expr)=>expr==='document.visibilityState === "visible"'?true:
      expr.includes('const elements=')?(nativeVisible?{x:80,y:40}:null):undefined,
    cdp:async(_s,method,params,tid)=>{calls.push({method,params,tid});return {}},
    connectBrowser:async()=>({send:async()=>({})}),
    acquireIdentityLease:async()=>{},extensionCall:async()=>{},
    pendingLeaseTabIds:new Set(),attach:async()=>{},sidFor:()=>{},
    navigateIdle:async()=>{},targets:new Map(),delay:async()=>{},
    leaseMutex:()=>({run:async cb=>cb()}),visibleSessions:()=>[],getQueueRegistry:async()=>({list:()=>({items:[]})}),
  });
  const session={targetId:'test-owned-target',targets:new Set(['test-owned-target']),
    poisoned:false,closing:false,pendingEffects:0};
  return {calls,session,h:factory.makeExtendedHelpers(session)};
}
test('focus emulation is scoped to the leased tab and reversible',async()=>{
 const f=harness(),h=await f.h;
 assert.deepEqual(await h.set_focus_emulation(true),{enabled:true,visible:true});
 assert.deepEqual(await h.set_focus_emulation(false),{enabled:false,visible:true});
 assert.deepEqual(f.calls,[
   {method:'Emulation.setFocusEmulationEnabled',params:{enabled:true},tid:'test-owned-target'},
   {method:'Emulation.setFocusEmulationEnabled',params:{enabled:false},tid:'test-owned-target'},
 ]);
 assert.equal(f.session.pendingEffects,0);
});
test('focus emulation rejects non-booleans and unowned tab targets',async()=>{
 const f=harness(),h=await f.h;
 await assert.rejects(h.set_focus_emulation('true'),/boolean/);
 f.session.targetId='foreign';
 await assert.rejects(h.set_focus_emulation(true),/owned active Session Tab/);
 assert.equal(f.calls.length,0);
});

test('native click targets one visible unobstructed owned control without changing window focus',async()=>{
 const f=harness(),h=await f.h;
 f.session.demoOperationTrack={recording:true,started_at_unix_ms:Date.now(),events:[],overflow:false};
 assert.deepEqual(await h.native_click('[data-gemini-submit]'),{clicked:true});
 assert.deepEqual(f.session.demoOperationTrack.events.map(e=>e.operation),['click']);
 assert.deepEqual(f.calls,[
  {method:'Input.dispatchMouseEvent',params:{type:'mouseMoved',x:80,y:40},tid:'test-owned-target'},
  {method:'Input.dispatchMouseEvent',params:{type:'mousePressed',x:80,y:40,button:'left',clickCount:1},tid:'test-owned-target'},
  {method:'Input.dispatchMouseEvent',params:{type:'mouseReleased',x:80,y:40,button:'left',clickCount:1},tid:'test-owned-target'},
 ]);
 assert.equal(f.session.pendingEffects,0);
});
test('native click refuses hidden, invalid and unowned controls without sending mouse events',async()=>{
 const f=harness({nativeVisible:false}),h=await f.h;
 await assert.rejects(h.native_click('#blocked'),/ambiguous, hidden/);
 await assert.rejects(h.native_click(''),/exact CSS selector/);
 f.session.targetId='foreign';await assert.rejects(h.native_click('#owned'),/owned active Session Tab/);
 assert.equal(f.calls.length,0);
});

test('native click, typed text and key presses join the Demo operation track without content',async()=>{
 const f=harness(),h=await f.h;
 f.session.demoOperationTrack={recording:true,started_at_unix_ms:Date.now(),events:[],overflow:false};
 await h.type_text('private words');
 await h.press_key('Enter');
 assert.deepEqual(f.session.demoOperationTrack.events.map(e=>e.operation),['type','key']);
 assert.doesNotMatch(JSON.stringify(f.session.demoOperationTrack.events),/private words|Enter/);
});
