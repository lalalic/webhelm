import test from 'node:test';
import assert from 'node:assert/strict';
import {makeOperationReceipt,appendOperationReceipt,operationTrackCommand} from '../../runtime/core/demo/operation-events.mjs';

test('Demo action event records dispatch interval and excludes typed content',()=>{
  const v=makeOperationReceipt({kind:'click',first_ms:100000,last_ms:100008,source:'cdp_dispatch_ack',target_id:'cdp-1'});
  assert.equal(v.at_unix_ms,100004);
  assert.equal(v.uncertainty_ms,8);
  assert.equal(v.audio_precision,'review_required');
  assert.deepEqual(Object.keys(v).filter(k=>/text|selector|password|value|keyCode/i.test(k)),[]);
  assert.throws(()=>makeOperationReceipt({kind:'click',first_ms:123,last_ms:99,source:'cdp_dispatch_ack'}),/time window/);
  assert.throws(()=>makeOperationReceipt({kind:'click',first_ms:10,last_ms:999999,source:'cdp_dispatch_ack'}),/time window/);
});

test('Demo op track arms per Session and never claims a click before delivery',()=>{
  const session={session_id:'owned-demo',poisoned:false,closing:false};
  assert.equal(appendOperationReceipt(session,{kind:'click',first_ms:10000,last_ms:10001,source:'cdp_dispatch_ack'}),null);
  const started=operationTrackCommand(session,'operation_track_start');
  assert.equal(started.recording,true);
  const at=Date.now();
  appendOperationReceipt(session,{kind:'click',first_ms:at,last_ms:at+8,source:'cdp_dispatch_ack'});
  appendOperationReceipt(session,{kind:'type',first_ms:at+20,last_ms:at+25,source:'dom_dispatch_ack'});
  session.demoOperationSuppressed=true;
  assert.equal(appendOperationReceipt(session,{kind:'type',first_ms:at+30,last_ms:at+35,source:'cdp_dispatch_ack'}),null);
  session.demoOperationSuppressed=false;
  const stopped=operationTrackCommand(session,'operation_track_stop');
  assert.equal(stopped.recording,false);
  assert.equal(stopped.events.length,2);
  assert.deepEqual(stopped.events.map(e=>e.operation),['click','type']);
  assert.equal(stopped.events[0].relative_ms,stopped.events[0].at_unix_ms-started.recording_started_at_unix_ms);
  assert.equal(stopped.events[0].timing_basis,'cdp_dispatch_ack');
  assert.equal(stopped.overflow,false);
  assert.equal(appendOperationReceipt(session,{kind:'click',first_ms:at+60,last_ms:at+62,source:'cdp_dispatch_ack'}),null);
  assert.equal(operationTrackCommand(session,'operation_track_status').events.length,2);
});

test('Demo video timeline and independent operation track share immutable absolute timestamps',()=>{
  const base=Date.now()-1000;
  const session={poisoned:false,closing:false,
    demoEngine:{state:{recording:true,paused:false,startedAt:base,events:[]}}};
  const first=Date.now();
  appendOperationReceipt(session,{kind:'key',first_ms:first,last_ms:first+2,source:'cdp_dispatch_ack'});
  const event=session.demoEngine.state.events[0];
  assert.equal(event.relative_ms,event.at_unix_ms-base);
  assert.equal(event.command,'operation');
  assert.equal(event.operation,'key');
  session.demoEngine.state.paused=true;
  appendOperationReceipt(session,{kind:'click',first_ms:first+15,last_ms:first+17,source:'cdp_dispatch_ack'});
  assert.equal(session.demoEngine.state.events.length,1);
});
