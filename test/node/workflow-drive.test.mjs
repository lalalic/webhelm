import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-workflow-drive-'));
process.env.WEBHELM_LOCAL_ROOT=path.join(temp,'local');
process.env.WEBHELM_CONFIG_ROOT=path.join(temp,'config');
const runs=await import('../../runtime/workflow-runs.mjs');
const {workflowCommand}=await import('../../runtime/cli-workflow.mjs');
const {agenda,RECHECK_MS}=await import('../../runtime/workflow-drive.mjs');

const definition={schema:'webhelm.workflow/v1',slug:'drive',title:'Drive',inputs:{topic:{description:'Topic',default:'tea'}},nodes:[
  {id:'research',title:'Research',steps:[
    {id:'fetch',kind:'action',title:'Fetch',platform:'xhs',action:'research',config:{query:'{{inputs.topic}}'}},
    {id:'think',kind:'agent',title:'Think',instructions:'Summarize {{steps.fetch.output}}.',output:'A summary'}]},
  {id:'outreach',title:'Outreach',needs:['research'],parallel:true,steps:[
    {id:'reply',kind:'agent',title:'Reply to the seller',writes:true,approval:'user',instructions:'Send the drafted reply.'}]},
  {id:'licence',title:'Licence',needs:['research'],steps:[
    {id:'issued',kind:'wait',title:'Licence issued',until:'The agent says it is issued',instructions:'Read the agent\'s latest message.'},
    {id:'sign',kind:'handoff',reason:'sign',title:'Sign the form',instructions:'Sign it yourself.'}]}]};
const file=path.join(temp,'drive.yaml');
fs.writeFileSync(file,JSON.stringify(definition));
runs.installWorkflow(file);

const calls=[];
const runPlatform=async(args,config)=>{calls.push({args,config});return {result:{ok:true,value:{notes:['n1']}}}};
const turn=id=>workflowCommand(['workflow','run',id],{runPlatform});

test('one turn scripts the ready Actions, then hands back exactly one agent step',async()=>{
  const id=runs.startRun('drive').id;
  const first=await turn(id);
  assert.equal(first.status,'agent_step');
  assert.deepEqual(first.ran,[{step:'fetch',ok:true}]);
  assert.deepEqual(calls[0].config,{query:'tea'});
  assert.equal(first.step.id,'think');
  assert.equal(first.step.expected_output,'A summary');
  assert.deepEqual(first.earlier_outputs,{fetch:{notes:['n1']}});
  assert.equal(first.commands.begin,`webhelm workflow begin ${id} think`);
  assert.equal(first.resume,`/webhelm workflow run ${id}`);
  // A step an earlier turn began is handed back again, without begin.
  runs.updateStep(id,'think',{status:'running',actor:'agent'});
  const again=await turn(id);
  assert.equal(again.step.id,'think');
  assert.equal(again.commands.begin,undefined);
  runs.updateStep(id,'think',{status:'done',output:{summary:'ok'},actor:'agent'});

  // A write waits for the user; the outside event is checked once, not looped on.
  const check=await turn(id);
  assert.equal(check.status,'check_wait');
  assert.equal(check.step.id,'issued');
  runs.updateStep(id,'issued',{status:'running',note:'Not yet',actor:'agent'});
  const stop=await turn(id);
  assert.equal(stop.status,'waiting_on_user');
  assert.deepEqual(stop.steps.map(s=>[s.id,s.state]),[['reply','needs_approval']]);
  assert.equal(agenda(id,{at:Date.now()+RECHECK_MS+1000}).status,'check_wait');

  // After the user approves, the next turn hands the write step back to the agent.
  runs.updateStep(id,'reply',{status:'approved',actor:'user'});
  const write=await turn(id);
  assert.equal(write.status,'agent_step');
  assert.equal(write.step.id,'reply');
  assert.equal(write.step.writes,true);
  assert.ok(write.step.approved_at);
  runs.updateStep(id,'reply',{status:'done',actor:'agent'});
  runs.updateStep(id,'issued',{status:'done',note:'Issued',actor:'agent'});

  // A hand-off ends the turn; the agent cannot do it.
  const sign=await turn(id);
  assert.equal(sign.status,'waiting_on_user');
  assert.deepEqual(sign.steps.map(s=>[s.id,s.reason]),[['sign','sign']]);
  assert.throws(()=>runs.updateStep(id,'sign',{status:'done',actor:'agent'}),/user's to do/);
  runs.updateStep(id,'sign',{status:'done',actor:'user'});
  assert.equal((await turn(id)).status,'done');
});

test('a blocked script stops the turn with the reason',async()=>{
  const id=runs.startRun('drive').id;
  const blocked=await workflowCommand(['workflow','run',id],{runPlatform:async()=>({result:{ok:true,value:{ok:false,status:'blocked',reason:'login'}}})});
  assert.equal(blocked.status,'blocked');
  assert.equal(blocked.steps[0].id,'fetch');
  assert.match(blocked.steps[0].note,/login/);
  assert.equal(blocked.ran[0].ok,false);
});
