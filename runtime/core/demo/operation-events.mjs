// Authentic Action dispatch timing, never a simulated click or secret/key log.
// Consumer must review timing precision before using audio cues.
export const OPERATION_SCHEMA = 'demo-operation/1';
const SOURCES = new Set(['cdp_dispatch_ack','dom_dispatch_ack','native_input_observed','xctest_dispatch_window']);
const KINDS = new Set(['click','type','key']);
export function makeOperationReceipt({kind,first_ms,last_ms,source,target_id=null,at_unix_ms=null}) {
  if(!KINDS.has(kind)||!SOURCES.has(source))throw Error('invalid Demo operation kind/source');
  if(![first_ms,last_ms].every(v=>Number.isSafeInteger(v)&&v>0)||last_ms<first_ms||last_ms-first_ms>30000)
    throw Error('invalid operation time window');
  const at=at_unix_ms ?? Math.round((first_ms+last_ms)/2);
  if(!Number.isSafeInteger(at)||at<first_ms||at>last_ms)throw Error('operation timestamp outside dispatch window');
  return {command:'operation',operation:kind,at_unix_ms:at,
    earliest_ms:first_ms,latest_ms:last_ms,uncertainty_ms:last_ms-first_ms,
    timing_basis:source,provenance:'action_dispatch_confirmed',target_id:target_id||null,
    audio_precision:'review_required'};
}
export function appendOperationReceipt(session,fields) {
  const track=session.demoOperationTrack,engine=session.demoEngine;
  if(!(track?.recording||engine?.state?.recording)||session.poisoned||session.closing||
    session.demoOperationSuppressed)return null;
  const receipt=makeOperationReceipt(fields);
  if(track?.recording) {
    if(track.events.length>=1000)track.overflow=true;
    else track.events.push({...receipt,relative_ms:receipt.at_unix_ms-track.started_at_unix_ms});
  }
  if(engine?.state?.recording&&!engine.state.paused&&engine.state.events.length<1000)
    engine.state.events.push({...receipt,relative_ms:receipt.at_unix_ms-engine.state.startedAt});
  return receipt;
}
export function operationTrackCommand(session,action) {
  if(action==='operation_track_start') {
    if(session.demoOperationTrack?.recording)throw Error('Demo operation track already active');
    session.demoOperationTrack={recording:true,started_at_unix_ms:Date.now(),events:[],overflow:false};
  } else if(action==='operation_track_stop') {
    if(!session.demoOperationTrack?.recording)throw Error('Demo operation track not active');
    session.demoOperationTrack.recording=false;
    session.demoOperationTrack.ended_at_unix_ms=Date.now();
  } else if(action!=='operation_track_status')throw Error('Unknown operation timeline command');
  const t=session.demoOperationTrack;
  if(!t)throw Error('No Demo operation timeline exists');
  return {protocol:OPERATION_SCHEMA,recording:t.recording,recording_started_at_unix_ms:t.started_at_unix_ms,
    recording_ended_at_unix_ms:t.ended_at_unix_ms||null,
    events:t.events.map(e=>({...e})),overflow:t.overflow};
}
