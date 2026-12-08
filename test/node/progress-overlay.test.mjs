import test from 'node:test';
import assert from 'node:assert/strict';
import {progressExpression,progressId} from '../../runtime/core/browser/progress-overlay.mjs';
import {actionDeadline} from '../../runtime/core/session/action-runner.mjs';
import {ipcTimeoutMs} from '../../runtime/core/ipc/client.mjs';
test('progress is session-scoped, plain text and bounded',()=>{
  assert.notEqual(progressId('a'),progressId('b'));
  assert.throws(()=>progressExpression('a','x'.repeat(501)));
  assert.throws(()=>progressExpression('a',{}));
  const source=progressExpression('a','<img src=x onerror=alert(1)>');
  assert.ok(source.includes('text.textContent=message'));
  assert.ok(!source.includes('innerHTML'));
  assert.ok(progressExpression('a',null).includes('host?.remove()'));
});
test('interactive timeout is bounded and independent of ordinary Actions',()=>{
  assert.equal(actionDeadline(undefined,undefined),180000);
  assert.equal(actionDeadline(undefined,'3000'),3000);
  assert.equal(actionDeadline(900000),900000);
  for(const bad of [0,Infinity,'900000',1200001])assert.throws(()=>actionDeadline(bad));
  assert.equal(ipcTimeoutMs('platform-run',900000),1020000);
});
