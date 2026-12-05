import test from 'node:test';
import assert from 'node:assert/strict';
import {sessionBadge} from '../../runtime/extension/session-badge.mjs';

test('active Sessions, not available pool slots, drive badge count',()=>{
  for(const [sessions,expected] of [[0,'0'],[1,'1'],[3,'3'],[8,'8'],[99,'99'],[100,'99+']]){
    const badge=sessionBadge({connected:true,sessionCount:sessions});
    assert.equal(badge.text,expected);
    assert.match(badge.title,new RegExp(sessions+' active Session'));
    assert.equal(badge.color,'#23915c');
    assert.equal(badge.iconState,'green');
  }
});
test('missing or stale daemon never incorrectly shows zero sessions',()=>{
  assert.equal(sessionBadge({connected:false,sessionCount:0}).text,'!');
  assert.equal(sessionBadge({connected:true,sessionCount:null}).text,'?');
  assert.equal(sessionBadge({connected:true,sessionCount:-1}).text,'?');
});

test('any failed site overrides toolbar color without losing session count',()=>{
  const offline=sessionBadge({connected:true,sessionCount:2,offlineSites:1});
  assert.equal(offline.text,'2');
  assert.equal(offline.color,'#d97706');
  assert.equal(offline.iconState,'orange');
  assert.match(offline.title,/1 Keep Alive site offline/);
  assert.equal(sessionBadge({connected:true,sessionCount:2,offlineSites:0}).color,'#23915c');
});

test('offline and human request color precedence',()=> {
  assert.equal(sessionBadge({connected:false,sessionCount:2,offlineSites:1,waitingUsers:1}).iconState,'gray');
  const red=sessionBadge({connected:true,sessionCount:2,offlineSites:1,waitingUsers:1});
  assert.equal(red.iconState,'red');
  assert.match(red.title,/waiting for user/);
});
