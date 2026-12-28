import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-workflow-script-'));
process.env.WEBHELM_LOCAL_ROOT=path.join(temp,'local');
process.env.WEBHELM_CONFIG_ROOT=path.join(temp,'config');
const runs=await import('../../runtime/workflow-runs.mjs');
const {workflowCommand}=await import('../../runtime/cli-workflow.mjs');
const {graduateStep}=await import('../../runtime/workflow-graduate.mjs');

const yaml=`schema: webhelm.workflow/v1
slug: weekly
title: Weekly
nodes:
  - id: research
    title: Research
    steps:
      - id: read          # an Official read-only Action
        kind: action
        title: Read
        platform: xhs
        action: research
        config: {operation: post}
      - id: brief
        kind: action
        title: Brief
        platform: chatgpt
        action: new-thread
        config: {prompt: "Summarize {{steps.read.output.title}}"}
      - id: compare       # still an agent step
        kind: agent
        title: Compare prices
        site: https://shopee.ph
        skill: cross-border-business
        tools: [webhelm-session]
        instructions: Search each product and note the price.
  - id: publish
    title: Publish
    needs: [research]
    steps:
      - id: post
        kind: action
        title: Post
        platform: xhs
        action: post
        approval: user
`;
const file=path.join(temp,'weekly.yaml');
function fakePlatform(results){
  const calls=[];
  const run=async(args,config)=>{calls.push({platform:args[2],action:args[3],mode:args[4],config});return results[args[3]]?.(config)??{result:{ok:true,value:{}}}};
  return {calls,run};
}
const cli=(platform,...args)=>workflowCommand(['workflow',...args],{runPlatform:platform.run});

test('script mode runs ready Actions in order, passes outputs on and stops at an agent step',async()=>{
  fs.writeFileSync(file,yaml);runs.installWorkflow(file);
  const id=runs.startRun('weekly').id;
  const p=fakePlatform({research:()=>({result:{ok:true,value:{title:'Tea'}}}),'new-thread':()=>({result:{ok:true,value:{thread:'t1'}}})});
  const out=await cli(p,'auto',id);
  assert.equal(out.stopped,'no_action_ready');
  assert.deepEqual(out.ran.map(r=>[r.step,r.ok]),[['read',true],['brief',true]]);
  assert.deepEqual(out.agent_steps,['compare']);
  assert.equal(p.calls[1].config.prompt,'Summarize Tea');
  assert.equal(p.calls[0].mode,'--auto-session');
  assert.deepEqual(runs.readRun(id).steps.brief.output,{thread:'t1'});
  assert.deepEqual(runs.planRun(runs.readRun(id)).automation,{scripted:3,total:4});
  runs.removeRun(id);
});

test('script mode stops when a site stops an Action and never runs a write before approval',async()=>{
  const id=runs.startRun('weekly').id;
  const p=fakePlatform({research:()=>({result:{ok:true,value:{ok:false,status:'blocked',reason:'captcha'}}})});
  const out=await cli(p,'auto',id);
  assert.equal(out.stopped,'step_stopped');
  assert.equal(runs.planRun(runs.readRun(id)).nodes[0].steps[0].note,'blocked: captcha');
  assert.equal(p.calls.length,1);
  runs.removeRun(id);
});

test('graduate turns an agent step into an action step, keeps comments, and adopt moves a run onto it',async()=>{
  fs.writeFileSync(file,yaml);runs.installWorkflow(file);
  const id=runs.startRun('weekly').id;
  runs.updateStep(id,'read',{status:'done',output:{title:'Tea'},actor:'agent'});
  runs.updateStep(id,'brief',{status:'done',actor:'agent'});
  runs.updateStep(id,'compare',{status:'running',actor:'agent'});
  assert.throws(()=>graduateStep(file,'read',{platform:'x',action:'y'}),/only agent steps graduate/);
  assert.throws(()=>graduateStep(file,'compare',{platform:'shopee'}),/--platform PLATFORM --action ACTION/);
  assert.throws(()=>graduateStep(file,'compare',{platform:'shopee',action:'post'}),/needs approval: user/);
  assert.equal(fs.readFileSync(file,'utf8'),yaml,'a refused graduation leaves the file unchanged');
  const g=await cli(fakePlatform({}),'graduate',file,'compare','--platform','shopee','--action','search','--config','{"keyword":"{{steps.read.output.title}}"}');
  assert.equal(g.kind,'action');
  const text=fs.readFileSync(file,'utf8');
  assert.match(text,/# an Official read-only Action/);
  assert.match(text,/# still an agent step/);
  assert.match(text,/instructions: Search each product/);
  assert.doesNotMatch(text,/skill: cross-border-business|tools:/);
  runs.installWorkflow(file);
  const adopted=await cli(fakePlatform({}),'adopt',id);
  assert.deepEqual(adopted.changed,['compare']);
  assert.equal(adopted.run.nodes[0].steps[2].state,'ready');
  assert.equal(adopted.run.automation.scripted,4);
  const p=fakePlatform({});
  const out=await cli(p,'auto',id);
  assert.deepEqual(out.ran.map(r=>r.step),['compare']);
  assert.deepEqual(p.calls[0].config,{keyword:'Tea'});
  assert.equal(out.stopped,'no_action_ready');
  assert.deepEqual(out.waiting_on_user,['post']);
  assert.equal(runs.readRun(id).log.some(e=>e.event==='adopted'),true);
  runs.removeRun(id);
});

test('adopt refuses a definition that drops a recorded step',async()=>{
  fs.writeFileSync(file,yaml);runs.installWorkflow(file);
  const id=runs.startRun('weekly').id;
  runs.updateStep(id,'read',{status:'done',actor:'agent'});
  fs.writeFileSync(file,yaml.replace('id: read ','id: read2 ').replace('steps.read.','steps.read2.'));
  runs.installWorkflow(file);
  await assert.rejects(cli(fakePlatform({}),'adopt',id),/no longer has recorded steps: read/);
  await assert.rejects(cli(fakePlatform({}),'auto',id,'--max','0'),/--max must be 1..100/);
  runs.removeRun(id);
});

test.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
