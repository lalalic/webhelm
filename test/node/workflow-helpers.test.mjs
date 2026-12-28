import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-workflow-helpers-'));
process.env.WEBHELM_LOCAL_ROOT=path.join(temp,'local');
process.env.WEBHELM_CONFIG_ROOT=path.join(temp,'config');
const runs=await import('../../runtime/workflow-runs.mjs');
const {workflowHelpers,withWorkflowHelpers,stepsForHost}=await import('../../runtime/core/browser/workflow-helpers.mjs');
const {createSessionExecution}=await import('../../runtime/core/session/execution.mjs');
const {createHelperSdk}=await import('../../runtime/action-worker/helper-sdk.mjs');

const definition={schema:'webhelm.workflow/v1',slug:'shop',title:'Shop',nodes:[
  {id:'research',title:'Research',parallel:true,steps:[
    {id:'prices',kind:'agent',title:'Prices',site:'https://shopee.ph',instructions:'Read prices.'},
    {id:'list',kind:'agent',title:'Bestsellers',site:'https://www.fastmoss.com/x',instructions:'Read the list.'}]},
  {id:'store',title:'Store',needs:['research'],steps:[
    {id:'deposit',kind:'handoff',reason:'pay',title:'Deposit',site:'https://seller.shopee.ph',instructions:'Pay it.'}]}]};
function start(){
  const file=path.join(temp,'shop.yaml');fs.writeFileSync(file,JSON.stringify(definition));
  runs.installWorkflow(file);return runs.startRun('shop').id;
}

test('Session helpers read and record agent steps, find the step for the current page and refuse hand-offs',async()=>{
  const id=start();
  let url='https://shopee.ph/search?keyword=nail';
  const w=workflowHelpers(async()=>({url}));
  assert.ok((await w['workflow.list']()).some(r=>r.id===id));
  assert.deepEqual((await w['workflow.next'](id)).ready.map(s=>s.id),['prices','list']);
  const here=await w['workflow.here'](id);
  assert.equal(here.host,'shopee.ph');
  assert.deepEqual(here.steps.map(s=>s.id),['prices']);
  assert.equal(here.steps[0].node_title,'Research');
  url='https://www.fastmoss.com/zh/e-commerce/saleslist?region=PH';
  assert.deepEqual((await w['workflow.here'](id)).steps.map(s=>s.id),['list']);
  url='chrome://newtab/';
  assert.deepEqual(await w['workflow.here'](id),{url,host:null,steps:[]});
  await w['workflow.begin'](id,'prices');
  assert.equal((await w['workflow.done'](id,'prices',{output:{low:99},note:'5 results'})).progress.done,1);
  assert.deepEqual(runs.readRun(id).steps.prices.output,{low:99});
  await assert.rejects(w['workflow.done'](id,'list',{output:{x:1n}}),/must be JSON/);
  await assert.rejects(w['workflow.done'](id,'list',{secret:1}),/Unknown Workflow helper option/);
  await assert.rejects(w['workflow.block'](id,'list'),/needs --note/);
  await w['workflow.done'](id,'list');
  url='https://seller.shopee.ph/portal';
  assert.deepEqual((await w['workflow.here'](id)).steps.map(s=>[s.id,s.state]),[['deposit','needs_user']]);
  await assert.rejects(w['workflow.done'](id,'deposit'),/user's to do \(pay\)/);
  await assert.rejects(w['workflow.skip'](id,'deposit',{note:'x'}),/user's to do/);
  assert.equal(runs.readRun(id).steps.deposit,undefined);
  runs.removeRun(id);
});

test('only ordinary Session Exec gets Workflow helpers; a HealAgent borrowed Session does not',async()=>{
  const seen=[];
  const base={page_info:async()=>({url:'https://example.com'}),snapshot:async()=>'x'};
  Object.defineProperty(base,'target_id',{get:()=>'live-target'});
  const session={session_id:'s1',workspace:'WebHelm',targetId:'t',inFlight:0,closing:false,poisoned:false,healing:null,
    sessionHelpers:base,mutex:{run:fn=>fn()}};
  const workerSupervisor={run:async(s,payload,helpers)=>{seen.push({payload,helpers});return {}}};
  const exec=createSessionExecution({sessions:new Map([['s1',session]]),workerSupervisor});
  await exec.execute({session_id:'s1',code:'1'});
  assert.equal(typeof seen[0].helpers['workflow.next'],'function');
  assert.equal(seen[0].helpers.target_id,'live-target');
  assert.equal(seen[0].helpers.snapshot,base.snapshot);
  session.healing='provider';
  await exec.execute({session_id:'s1',code:'1',borrowed_session:true});
  assert.equal(seen[1].payload.borrowed,true);
  assert.equal(seen[1].helpers,base);
  assert.equal(seen[1].helpers['workflow.next'],undefined);
  assert.equal(withWorkflowHelpers(base).snapshot,base.snapshot);
  assert.deepEqual(stepsForHost({nodes:[]},'x'),[]);
});

test('the worker namespace forwards helpers.workflow calls by name',async()=>{
  const calls=[];
  const sdk=createHelperSdk({names:['snapshot'],call:async(name,args)=>{calls.push([name,args]);return 'ok'},sync:()=>null});
  assert.equal(await sdk.workflow.done('run-20261228-abcdef','prices',{note:'n'}),'ok');
  await sdk.workflow.here('run-20261228-abcdef');
  assert.deepEqual(calls,[['workflow.done',['run-20261228-abcdef','prices',{note:'n'}]],['workflow.here',['run-20261228-abcdef']]]);
  assert.ok(Object.isFrozen(sdk.workflow));
});

test.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
