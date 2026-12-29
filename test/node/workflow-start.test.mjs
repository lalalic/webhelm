import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-workflow-start-'));
process.env.WEBHELM_LOCAL_ROOT=path.join(temp,'local');
process.env.WEBHELM_CONFIG_ROOT=path.join(temp,'config');
const runs=await import('../../runtime/workflow-runs.mjs');
const {workflowControl}=await import('../../runtime/workflow-control.mjs');
const {ControlChannel}=await import('../../runtime/extension/control-channel.mjs');
const {changedInputs}=await import('../../runtime/extension/workflows-panel.mjs');

const definition={schema:'webhelm.workflow/v1',slug:'demo',title:'Demo',description:'Two steps',
  inputs:{topic:{description:'Topic',default:'tea'},limit:{description:'How many',default:5},market:{description:'Market'}},
  nodes:[{id:'one',title:'One',steps:[{id:'read',kind:'agent',title:'Read',instructions:'Read {{inputs.topic}}.'}]}]};
const file=path.join(temp,'demo.yaml');
fs.writeFileSync(file,JSON.stringify(definition));
runs.installWorkflow(file);

function channel(){
  let now=1000;const storage={};
  const chrome={storage:{session:{async get(k){return {[k]:structuredClone(storage[k])}},async set(r){Object.assign(storage,structuredClone(r))}}}};
  return new ControlChannel(chrome,()=>now,()=>'req-1');
}

test('Advance lists installed workflows with their inputs',()=>{
  const data=workflowControl({action:'workflows-list'});
  assert.deepEqual(data.workflows.map(w=>w.slug),['demo']);
  assert.deepEqual(data.workflows[0].inputs,[
    {name:'topic',description:'Topic',default:'tea'},{name:'limit',description:'How many',default:5},{name:'market',description:'Market'}]);
  assert.ok(Array.isArray(data.runs));
});

test('a start from Advance carries only a workflow name, a run name and text inputs',async()=>{
  const c=channel();
  await c.poll([]);
  for(const start of [undefined,{slug:'../x'},{slug:'demo',title:'x'.repeat(121)},{slug:'demo',inputs:{'Bad-Key':'1'}},
    {slug:'demo',inputs:{topic:1}},{slug:'demo',inputs:{topic:'x'.repeat(2001)}},{slug:'demo',inputs:[]}])
    await assert.rejects(c.requestWorkflow('workflows-start',undefined,undefined,undefined,start),/Invalid Workflow start/);
  await c.requestWorkflow('workflows-start',undefined,undefined,undefined,{slug:'demo',title:'Philippines',inputs:{topic:'nails'},extra:'dropped'});
  const pending=await c.poll([]);
  assert.deepEqual(pending,{id:'req-1',action:'workflows-start',start:{slug:'demo',title:'Philippines',inputs:{topic:'nails'}}});
  const data=workflowControl(pending);
  const run=runs.readRun(data.started);
  assert.equal(run.title,'Philippines');
  assert.deepEqual(run.inputs,{topic:'nails',limit:5});
  assert.equal(run.log[0].by,'user');
  assert.ok(data.runs.some(r=>r.id===data.started));
  runs.removeRun(data.started);
});

test('starting keeps defaults for empty inputs and refuses unknown workflows and inputs',()=>{
  const data=workflowControl({action:'workflows-start',start:{slug:'demo',inputs:{topic:''}}});
  const run=runs.readRun(data.started);
  assert.equal(run.title,'Demo');
  assert.deepEqual(run.inputs,{topic:'tea',limit:5});
  runs.removeRun(data.started);
  assert.throws(()=>workflowControl({action:'workflows-start',start:{slug:'missing'}}),/not installed/);
  assert.throws(()=>workflowControl({action:'workflows-start',start:{slug:'demo',inputs:{nope:'1'}}}),/Unknown workflow input/);
});

test('the start form sends only the inputs the user changed',()=>{
  const workflow=workflowControl({action:'workflows-list'}).workflows[0];
  assert.deepEqual(changedInputs(workflow,{topic:'tea',limit:'5',market:''}),{});
  assert.deepEqual(changedInputs(workflow,{topic:' nails ',limit:'5',market:'PH'}),{topic:'nails',market:'PH'});
});
