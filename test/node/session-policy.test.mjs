import {test} from 'node:test';
import assert from 'node:assert/strict';
import {staleSession,idleUrlFromIdentity,sameIdleUrl,SESSION_IDLE_MS,endedDesignSessions} from '../../runtime/session-lifecycle.mjs';

test('session heartbeat and inflight operations prevent reclaim',()=>{
  const s={last_used_at:100,inFlight:0,closing:false};
  assert.equal(staleSession(s,100+SESSION_IDLE_MS-1),false);
  assert.equal(staleSession(s,100+SESSION_IDLE_MS),true);
  s.inFlight=1;
  assert.equal(staleSession(s,100+SESSION_IDLE_MS*10),false);
  s.inFlight=0;s.last_used_at=100+SESSION_IDLE_MS*10;
  assert.equal(staleSession(s,100+SESSION_IDLE_MS*10),false);
  s.poisoned=true;
  assert.equal(staleSession(s,100+SESSION_IDLE_MS*10),true,'Poisoned Session is collectible on next Tab request');
  s.pendingEffects=1;
  assert.equal(staleSession(s,100+SESSION_IDLE_MS*20),false,'In-flight CDP effects block unsafe Tab reuse');
  s.pendingEffects=0;
  s.closing=true;
  assert.equal(staleSession(s,100+SESSION_IDLE_MS*20),false);
});
test('idle URL retains workspace and original tab identity',()=>{
  const identity='chrome-extension://abc/workspace.html?workspace=Neo&role=lease&tabId=31';
  const idle=idleUrlFromIdentity(identity);
  assert.equal(idle,'chrome-extension://abc/workspace.html?workspace=Neo&role=idle');
  assert.equal(sameIdleUrl(idle,idle),true);
  assert.equal(sameIdleUrl(identity,idle),false);
  assert.throws(()=>idleUrlFromIdentity('https://example.com'),/invalid/);
  assert.throws(()=>idleUrlFromIdentity('chrome-extension://abc/helm.html?role=lease&tabId=31'),/workspace/);
});

test('new Lease tabId is absent from idle URL',()=>{
  const lease = 'chrome-extension://abc/helm.html?workspace=WebHelm&role=lease&tabId=483';
  const idle = 'chrome-extension://abc/helm.html?workspace=WebHelm&role=idle';
  assert.equal(idleUrlFromIdentity(lease), idle);
  assert.equal(idleUrlFromIdentity(lease.replace('483','999')), idle);
});

test('unrelated Lease query parameters are never carried into idle URLs',()=>{
  const lease='chrome-extension://abc/helm.html?workspace=WebHelm&role=lease&tabId=41&trace=hello';
  assert.equal(idleUrlFromIdentity(lease),'chrome-extension://abc/helm.html?workspace=WebHelm&role=idle');
});

test('daemon opt-out marks idle URLs without changing lease identity',()=>{
  const lease='chrome-extension://abc/helm.html?workspace=WebHelm&role=lease&tabId=17';
  const previous=process.env.WEBHELM_SPONSOR_OPT_OUT;
  process.env.WEBHELM_SPONSOR_OPT_OUT='1';
  try {
    const idle='chrome-extension://abc/helm.html?workspace=WebHelm&role=idle#sponsor-opt-out=1';
    assert.equal(idleUrlFromIdentity(lease),idle);
    assert.equal(sameIdleUrl(idleUrlFromIdentity(lease),idle),true);
  } finally {
    if (previous===undefined) delete process.env.WEBHELM_SPONSOR_OPT_OUT; else process.env.WEBHELM_SPONSOR_OPT_OUT=previous;
  }
});


test('unsplit closes only Design Mode-created Sessions after a confirmed Extension snapshot',()=>{
  const created={session_id:'created',designOwned:true,designWasEnabled:true,closing:false};
  const attached={session_id:'attached',designOwned:false,designWasEnabled:true,closing:false};
  const ordinary={session_id:'ordinary',designOwned:false,closing:false};
  const preparing={session_id:'preparing',designOwned:true,designWasEnabled:false,closing:false};
  const stopping={session_id:'stopping',designOwned:true,designWasEnabled:true,closing:true};
  const all=[created,attached,ordinary,preparing,stopping];
  assert.deepEqual(endedDesignSessions(all,null),[], 'daemon disconnect is not Unsplit');
  assert.deepEqual(endedDesignSessions(all,['created']),[], 'active split must stay alive');
  assert.deepEqual(endedDesignSessions(all,[]).map(s=>s.session_id),['created'],
    'only the completed Design-created Session should be reclaimed');
});
