import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-workflow-chat-'));
process.env.WEBHELM_LOCAL_ROOT=path.join(temp,'local');
process.env.WEBHELM_CONFIG_ROOT=path.join(temp,'config');
const runs=await import('../../runtime/workflow-runs.mjs');
const {workflowControl,workflowChatPage}=await import('../../runtime/workflow-control.mjs');
const {ControlChannel}=await import('../../runtime/extension/control-channel.mjs');
const {workflowPrompt}=await import('../../runtime/extension/design-quick.mjs');

const definition={schema:'webhelm.workflow/v1',slug:'chat-demo',title:'Chat demo',
  nodes:[{id:'one',title:'One',steps:[
    {id:'look',kind:'agent',title:'Look',site:'https://shop.example.com/list',instructions:'Look.'},
    {id:'sign',kind:'handoff',reason:'sign',title:'Sign',instructions:'Sign it yourself.'}]}]};
const file=path.join(temp,'chat-demo.yaml');
fs.writeFileSync(file,JSON.stringify(definition));
runs.installWorkflow(file);

function channel(){
  let now=1000;const storage={};
  const chrome={storage:{session:{async get(k){return {[k]:structuredClone(storage[k])}},async set(r){Object.assign(storage,structuredClone(r))}}}};
  return new ControlChannel(chrome,()=>now,()=>'req-1');
}

test('a chat request names one run and one of the three chats, and nothing else',async()=>{
  const id=runs.startRun('chat-demo').id;
  const c=channel();await c.poll([]);
  await assert.rejects(c.requestWorkflow('workflows-chat',id,undefined,undefined,undefined,'bing'),/Invalid Design Mode chat/);
  await assert.rejects(c.requestWorkflow('workflows-chat','../x',undefined,undefined,undefined,'chatgpt'),/Invalid Workflow step/);
  await assert.rejects(c.requestWorkflow('workflows-chat',id,'look',undefined,undefined,'chatgpt'),/Invalid Workflow step/);
  await c.requestWorkflow('workflows-chat',id,undefined,undefined,undefined,'chatgpt');
  assert.deepEqual(await c.poll([]),{id:'req-1',action:'workflows-chat',runId:id,provider:'chatgpt'});
  runs.removeRun(id);
});

test('the chat opens the next agent step site on the left, and a finished run gets none',()=>{
  const id=runs.startRun('chat-demo').id;
  assert.equal(workflowChatPage(id),'https://shop.example.com/list');
  runs.updateStep(id,'look',{status:'done',actor:'agent'});
  assert.equal(workflowChatPage(id),null,'only a hand-off is left: a blank page');
  runs.updateStep(id,'sign',{status:'done',actor:'user'});
  assert.throws(()=>workflowChatPage(id),/finished/);
  runs.removeRun(id);
});

test('the chat prompt continues the run through the paired Session and stops for the user',()=>{
  const text=workflowPrompt({sessionId:'0123456789abcdef',profile:'work',runId:'chat-demo-20261230-abc123'});
  assert.match(text,/webhelm --profile work workflow run chat-demo-20261230-abc123 --session-id 0123456789abcdef/);
  assert.match(text,/webhelm --profile work session exec 0123456789abcdef/);
  assert.match(text,/Never pay, sign, accept terms or send a message for me/);
  assert.throws(()=>workflowPrompt({sessionId:'0123456789abcdef',runId:'bad'}),/Invalid Workflow run/);
});

test('a delete request names only a run, and the daemon removes it',async()=>{
  const id=runs.startRun('chat-demo').id;
  const c=channel();await c.poll([]);
  await c.requestWorkflow('workflows-remove',id);
  const pending=await c.poll([]);
  assert.deepEqual(pending,{id:'req-1',action:'workflows-remove',runId:id});
  const data=workflowControl(pending);
  assert.equal(data.removed,id);
  assert.ok(!data.runs.some(r=>r.id===id));
  assert.throws(()=>runs.readRun(id));
});
