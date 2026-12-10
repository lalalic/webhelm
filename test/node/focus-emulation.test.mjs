import test from 'node:test';
import assert from 'node:assert/strict';
import {createBrowserHelpers} from '../../runtime/core/browser/helpers.mjs';
function harness(){
  const calls=[];
  const factory=createBrowserHelpers({
    evaluate:async(_s,expr)=>expr==='document.visibilityState === "visible"',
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
