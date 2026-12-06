import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareProfileDeletion,waitForBrowserExit,closeProfileChrome} from '../../runtime/core/control/profile-delete.mjs';

test('delete guards default, active work, uncertain leases and wrong browser identity',async()=>{
 const trace=[],layout={name:'work',config:'/cfg/profiles/work',local:'/local/profiles/work',profile_dir:'/local/profiles/work/chrome'};
 const base={name:'work',busy:()=>false,pause:()=>trace.push('pause'),release:()=>trace.push('release'),queue:{stopScheduler:async()=>trace.push('queue')},restartState:async()=>({restart_allowed:true,session_count:0,blocking_lease_count:0}),chrome:async()=>({mode:'managed',pid:99,profile_dir:layout.profile_dir}),closeChrome:async()=>trace.push('close'),shutdown:async({deleteLayout,unlock})=>{assert.equal(deleteLayout,layout);trace.push('shutdown');unlock()},lock:()=>{trace.push('lock');return ()=>trace.push('unlock')},layoutFor:()=>layout};
 await assert.rejects(prepareProfileDeletion({...base,name:'default'}),/Default Profile/);assert.deepEqual(trace,[]);
 await assert.rejects(prepareProfileDeletion({...base,busy:()=>true}),/Finish active/);assert.deepEqual(trace,['lock','unlock']);trace.length=0;
 await assert.rejects(prepareProfileDeletion({...base,restartState:async()=>({restart_allowed:false})}),/Finish active/);assert.deepEqual(trace,['lock','pause','queue','release','unlock']);trace.length=0;
 await assert.rejects(prepareProfileDeletion({...base,chrome:async()=>({mode:'managed',pid:99,profile_dir:'/local/chrome'})}),/identity/);trace.length=0;
 const finish=await prepareProfileDeletion(base);assert.deepEqual(trace,['lock','pause','queue']);await finish();assert.deepEqual(trace,['lock','pause','queue','close','shutdown','unlock']);trace.length=0;
 const fail=await prepareProfileDeletion({...base,closeChrome:async()=>{throw Error('not closed')}});
 await assert.rejects(fail(),/not closed/);assert.deepEqual(trace,['lock','pause','queue','release','unlock']);
});
test('deletion requires proven Chrome exit and same identity',async()=>{
 let calls=0;
 await waitForBrowserExit(5,{alive:()=>++calls<3,wait:async()=>{}});assert.equal(calls,3);
 await assert.rejects(waitForBrowserExit(5,{alive:()=>true,wait:async()=>{}}),/did not exit/);
 await assert.rejects(closeProfileChrome({pid:5,profile_dir:'/test'},{pid:6,profile_dir:'/test'},{send:()=>{throw Error('unexpected')}}),/identity changed/);
});
