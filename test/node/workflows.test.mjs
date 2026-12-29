import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-workflows-'));
process.env.WEBHELM_LOCAL_ROOT=path.join(temp,'local');
process.env.WEBHELM_CONFIG_ROOT=path.join(temp,'config');
const def=await import('../../runtime/workflow-definition.mjs');
const runs=await import('../../runtime/workflow-runs.mjs');
const {workflowControl}=await import('../../runtime/workflow-control.mjs');
const {ControlChannel}=await import('../../runtime/extension/control-channel.mjs');

const base=()=>({schema:'webhelm.workflow/v1',slug:'demo',title:'Demo',inputs:{topic:{description:'Topic',default:'tea'}},nodes:[
  {id:'research',title:'Research',steps:[
    {id:'read',kind:'action',title:'Read',platform:'xhs',action:'research',config:{operation:'post',note_url:'{{inputs.topic}}'}},
    {id:'summarize',kind:'agent',title:'Summarize',instructions:'Summarize the note.'}]},
  {id:'publish',title:'Publish',needs:['research'],steps:[
    {id:'pay',kind:'handoff',reason:'pay',title:'Pay',instructions:'Pay the fee yourself.'},
    {id:'post',kind:'action',title:'Post',platform:'xhs',action:'post',approval:'user',config:{title:'{{steps.read.output.title}}',tags:'{{steps.read.output.tags}}'}},
    {id:'cooldown',kind:'wait',title:'Wait',until:'Two days pass',min_days:2}]}]});
function install(definition=base()){
  const file=path.join(temp,`${definition.slug}.yaml`);
  fs.writeFileSync(file,JSON.stringify(definition));
  return runs.installWorkflow(file);
}
const state=(plan,id)=>plan.nodes.flatMap(n=>n.steps).find(s=>s.id===id).state;

test('definitions must make paying, terms and submissions hand-offs, and gate writes behind approval',()=>{
  assert.ok(def.validateWorkflow(base()));
  const broken=base();
  broken.nodes[1].steps[1].approval=undefined;
  assert.throws(()=>def.validateWorkflow(broken),/Action post writes outside the browser, so it needs approval: user/);
  const agentReason=base();agentReason.nodes[0].steps[1].reason='pay';
  assert.throws(()=>def.validateWorkflow(agentReason),/must be hand-offs/);
  const writer=base();writer.nodes[0].steps[1].writes=true;
  assert.throws(()=>def.validateWorkflow(writer),/agent step that writes needs approval/);
  const handoff=base();delete handoff.nodes[1].steps[0].instructions;
  assert.throws(()=>def.validateWorkflow(handoff),/hand-off needs instructions/);
  const cycle=base();cycle.nodes[0].needs=['publish'];
  assert.throws(()=>def.validateWorkflow(cycle),/cycle: research -> publish -> research|cycle: publish -> research -> publish/);
  const ref=base();ref.nodes[0].steps[0].config.x='{{steps.nope.output}}';
  assert.throws(()=>def.validateWorkflow(ref),/unknown step nope/);
  const dup=base();dup.nodes[1].steps[2].id='read';
  assert.throws(()=>def.validateWorkflow(dup),/duplicated/);
  assert.throws(()=>def.parseWorkflowText('a: [','bad.yaml'),/invalid YAML/);
});

test('templates keep types for whole values and fail until the value exists',()=>{
  const context={inputs:{n:3},steps:{read:{output:{title:'Hi',tags:['a','b']}}}};
  assert.deepEqual(def.resolveTemplates({a:'{{steps.read.output.tags}}',b:'T: {{steps.read.output.title}} x{{inputs.n}}',c:'{{inputs.n}}'},context),{a:['a','b'],b:'T: Hi x3',c:3});
  assert.throws(()=>def.resolveTemplates('{{steps.post.output.url}}',context),/no value yet/);
});

test('the bundled Southeast Asia TikTok Shop workflow is valid and keeps every user step a hand-off',()=>{
  const d=def.readWorkflowFile(path.join(repo,'skills/webhelm/workflows/sea-tiktok-shop.yaml'));
  const steps=def.allSteps(d).map(x=>x.step);
  assert.equal(d.nodes.length,14);
  for(const id of ['onboarding-identity','onboarding-terms','onboarding-submit','deposit','payout-bind','bank-open','samples','ads','first-withdrawal'])
    assert.equal(steps.find(s=>s.id===id).kind,'handoff',id);
  for(const s of steps.filter(s=>s.writes))assert.equal(s.approval,'user',s.id);
  assert.ok(steps.some(s=>s.kind==='action'&&s.platform==='xhs'));
});

test('Shopee light workflow allows research during registration and fences real commerce',()=>{
  const d=def.readWorkflowFile(path.join(repo,'skills/webhelm/workflows/shopee-light-dropship.yaml'));
  const steps=def.allSteps(d).map(x=>x.step);
  assert.equal(d.nodes.length,10);
  assert.equal(steps.length,48);
  for(const id of ['erp-account','store-identity','store-terms','store-submit','seller-access',
    'payout-wallet','erp-authorization','procurement-auth','warehouse-account',
    'choose-sku','listing-publish','procurement-payment'])
    assert.equal(steps.find(s=>s.id===id).kind,'handoff',id);
  for(const s of steps.filter(s=>s.writes))assert.equal(s.approval,'user',s.id);
  assert.deepEqual(d.nodes.find(n=>n.id==='onboarding').needs,['licence','route','supplier']);
  assert.deepEqual(d.nodes.find(n=>n.id==='integration').needs,['onboarding','supplier']);
  assert.deepEqual(d.nodes.find(n=>n.id==='settlement').needs,['fulfilment']);
  install(d);
  let plan=runs.startRun(d.slug,{profile:'default'});
  assert.deepEqual(new Set(plan.ready),new Set(['swarm-policy','actual-onboarding-form','erp-exact-flow','licence-issued']));
  assert.equal(state(plan,'store-submit'),'locked');
  for(const id of ['swarm-policy','actual-onboarding-form','erp-exact-flow'])
    plan=runs.updateStep(plan.id,id,{status:'done',actor:'agent',output:{fixture:true}});
  assert.equal(state(plan,'competitor-research'),'ready');
  assert.equal(state(plan,'supplier-public'),'ready');
  assert.equal(state(plan,'store-submit'),'locked');
  assert.equal(state(plan,'procurement-payment'),'locked');
  assert.equal(state(plan,'actual-revenue'),'locked');
});

test('a run moves node by node; hand-offs and approvals are the user\'s alone',()=>{
  install();
  let plan=runs.startRun('demo',{profile:'default'});
  const id=plan.id;
  assert.match(id,/^demo-\d{8}-[a-f0-9]{6}$/);
  assert.deepEqual(plan.ready,['read']);
  assert.equal(state(plan,'summarize'),'locked');
  assert.equal(state(plan,'pay'),'locked');
  const next=runs.nextSteps(id);
  assert.equal(next.ready[0].config.note_url,'tea');
  assert.throws(()=>runs.updateStep(id,'summarize',{status:'done',actor:'agent'}),/locked/);
  runs.updateStep(id,'read',{status:'done',output:{title:'Hello',tags:['x']},actor:'agent'});
  plan=runs.updateStep(id,'summarize',{status:'done',actor:'agent'});
  assert.equal(plan.nodes[0].state,'done');
  assert.equal(state(plan,'pay'),'needs_user');
  assert.deepEqual(plan.needs_user,['pay']);
  assert.throws(()=>runs.updateStep(id,'pay',{status:'done',actor:'agent'}),/user's to do \(pay\)/);
  assert.throws(()=>runs.updateStep(id,'pay',{status:'skipped',note:'x',actor:'agent'}),/user's to do/);
  plan=runs.updateStep(id,'pay',{status:'done',actor:'user'});
  assert.equal(state(plan,'post'),'needs_approval');
  assert.throws(()=>runs.updateStep(id,'post',{status:'running',actor:'agent'}),/needs_approval/);
  assert.throws(()=>runs.updateStep(id,'post',{status:'approved',actor:'agent'}),/Only the user can approve/);
  assert.throws(()=>runs.updateStep(id,'post',{status:'done',actor:'user'}),/only finish a hand-off or reopen/);
  plan=runs.updateStep(id,'post',{status:'approved',actor:'user'});
  assert.equal(state(plan,'post'),'ready');
  assert.deepEqual(runs.nextSteps(id).ready[0].config,{title:'Hello',tags:['x']});
  plan=runs.updateStep(id,'post',{status:'done',output:{url:'u'},actor:'agent'});
  assert.equal(state(plan,'cooldown'),'waiting');
  assert.throws(()=>runs.updateStep(id,'cooldown',{status:'done',actor:'agent'}),/waiting/);
  const later=runs.planRun(runs.readRun(id),Date.now()+3*86400000);
  assert.equal(state(later,'cooldown'),'ready');
  // Reopening a finished write clears its approval, so it cannot run again unasked.
  plan=runs.updateStep(id,'post',{status:'pending',actor:'agent'});
  assert.equal(state(plan,'post'),'needs_approval');
  assert.throws(()=>runs.updateStep(id,'pay',{status:'pending',actor:'agent'}),/user's to do/);
  assert.throws(()=>runs.updateStep(id,'read',{status:'blocked',actor:'agent'}),/already done/);
  runs.updateStep(id,'read',{status:'pending',actor:'agent'});
  assert.throws(()=>runs.updateStep(id,'read',{status:'blocked',actor:'agent'}),/needs --note/);
  plan=runs.updateStep(id,'read',{status:'blocked',note:'CAPTCHA',actor:'agent'});
  assert.equal(plan.state,'blocked');
  assert.equal(runs.readRun(id).log.at(-1).note,'CAPTCHA');
  assert.ok(runs.listRuns().some(r=>r.id===id));
  assert.deepEqual(runs.removeRun(id),{id,removed:true});
});

test('parallel nodes open every step at once, and runs keep their definition snapshot',()=>{
  const d=base();d.nodes[0].parallel=true;install(d);
  const plan=runs.startRun('demo');
  assert.deepEqual(plan.ready,['read','summarize']);
  const ordered=base();ordered.nodes[0].steps[1].after=['read'];
  assert.throws(()=>def.validateWorkflow(ordered),/only for steps of a parallel node/);
  ordered.nodes[0].parallel=true;ordered.nodes[0].steps[1].after=['nope'];
  assert.throws(()=>def.validateWorkflow(ordered),/earlier steps of the same node/);
  ordered.nodes[0].steps[1].after=['read'];install(ordered);
  const gated=runs.startRun('demo');
  assert.deepEqual(gated.ready,['read']);
  runs.removeRun(gated.id);
  const changed=base();changed.title='Changed';install(changed);
  assert.equal(runs.readRun(plan.id).definition.title,'Demo');
  assert.throws(()=>runs.startRun('demo',{inputs:{bogus:1}}),/Unknown workflow input bogus/);
  runs.removeRun(plan.id);
});

test('Extension requests carry only Workflow ids to the daemon, which records them as the user',async()=>{
  install();
  const plan=runs.startRun('demo');
  runs.updateStep(plan.id,'read',{status:'done',output:{title:'T',tags:[]},actor:'agent'});
  runs.updateStep(plan.id,'summarize',{status:'done',actor:'agent'});
  let now=1000;const storage={};
  const chrome={storage:{session:{async get(k){return {[k]:structuredClone(storage[k])}},async set(r){Object.assign(storage,structuredClone(r))}}}};
  const channel=new ControlChannel(chrome,()=>now,()=>'req-1');
  await channel.poll([]);
  await assert.rejects(channel.requestWorkflow('workflows-delete',plan.id,'pay'),/Invalid Workflow action/);
  await assert.rejects(channel.requestWorkflow('workflows-handoff-done','../x','pay'),/Invalid Workflow step/);
  await channel.requestWorkflow('workflows-handoff-done',plan.id,'pay');
  const pending=await channel.poll([]);
  assert.deepEqual(pending,{id:'req-1',action:'workflows-handoff-done',runId:plan.id,stepId:'pay'});
  const data=workflowControl(pending);
  const after=data.runs.find(r=>r.id===plan.id);
  assert.equal(state(after,'pay'),'done');
  assert.equal(after.nodes[1].steps[0].by,'user');
  const result=await channel.complete('req-1',{ok:true,data});
  assert.ok(Array.isArray(result.data.runs));
  assert.throws(()=>workflowControl({action:'workflows-approve',runId:plan.id,stepId:'read'}),/needs no approval/);
  runs.removeRun(plan.id);
});

test('CLI records agent steps and refuses hand-offs',()=>{
  const env={...process.env,WEBHELM_LOCAL_ROOT:path.join(temp,'cli-local'),WEBHELM_CONFIG_ROOT:path.join(temp,'cli-config'),NODE_NO_WARNINGS:'1'};
  const cli=(...args)=>JSON.parse(execFileSync(process.execPath,[path.join(repo,'bin/webhelm.mjs'),'workflow',...args],{env,encoding:'utf8'}));
  const file=path.join(temp,'cli.yaml');fs.writeFileSync(file,JSON.stringify(base()));
  assert.equal(cli('validate',file).steps,5);
  assert.equal(cli('install',file).slug,'demo');
  const id=cli('start','demo','--input','topic=green').id;
  assert.equal(cli('next',id).ready[0].config.note_url,'green');
  cli('done',id,'read','--output','{"title":"A","tags":[]}');
  assert.equal(cli('done',id,'summarize','--note','ok').progress.done,2);
  assert.throws(()=>execFileSync(process.execPath,[path.join(repo,'bin/webhelm.mjs'),'workflow','done',id,'pay'],{env,stdio:'pipe'}),/user's to do/);
  assert.match(execFileSync(process.execPath,[path.join(repo,'bin/webhelm.mjs'),'workflow','--help'],{env,encoding:'utf8'}),/WebHelm side panel \(Extension menu → Workflows\)/);
  assert.equal(cli('list').runs[0].needs_user[0],'pay');
});

test.after(()=>fs.rmSync(temp,{recursive:true,force:true}));

test('the side panel lists the steps on the current site and is the only tabless sender allowed',async()=>{
  const {stepsOnHost,waitingOnUser}=await import('../../runtime/extension/workflows-panel.mjs');
  const run={nodes:[{id:'n',title:'N',steps:[
    {id:'a',state:'needs_user',site:'https://seller.example.com/x'},
    {id:'b',state:'done',site:'https://example.com'},
    {id:'c',state:'ready',site:'https://www.example.com'},
    {id:'d',state:'locked',site:'https://example.com'},
    {id:'e',state:'ready'}]}]};
  assert.deepEqual(stepsOnHost(run,'example.com').map(x=>x.step.id),['c']);
  assert.deepEqual(stepsOnHost(run,'seller.example.com').map(x=>x.step.id),['a','c']);
  assert.deepEqual(stepsOnHost(run,'notexample.com'),[]);
  assert.deepEqual(stepsOnHost(run,null),[]);
  assert.deepEqual(waitingOnUser(run).map(x=>x.step.id),['a']);
  const ext=path.join(repo,'runtime/extension');
  const manifest=JSON.parse(fs.readFileSync(path.join(ext,'manifest.json'),'utf8'));
  assert.ok(manifest.permissions.includes('sidePanel'));
  assert.equal(manifest.side_panel.default_path,'sidepanel.html');
  const worker=fs.readFileSync(path.join(ext,'service-worker.mjs'),'utf8');
  assert.match(worker,/sender\?\.url===chrome\.runtime\.getURL\("sidepanel\.html"\)/);
  assert.match(worker,/if\(sender\.tab\)throw Error\("Workflows require the WebHelm side panel/);
});
