// Workflow definitions and run state on this device. Runs keep a snapshot of
// their definition, so editing a workflow never changes a run in progress.
// The CLI (agent) and the daemon (Extension Advance, user) share these files;
// every change takes a short directory lock and is written atomically.
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {sharedLocalRoot} from './profile-selection.mjs';
import {readWorkflowFile,validateWorkflow,allSteps,needsApproval,resolveTemplates} from './workflow-definition.mjs';

export const RUN_SCHEMA='webhelm.workflow-run/v1';
const DAY=86400000,LOG_LIMIT=200,LOCK_STALE_MS=15000;
export const workflowsDir=()=>path.join(sharedLocalRoot(),'workflows');
export const runsDir=()=>path.join(sharedLocalRoot(),'workflow-runs');
const RUN_ID=/^[a-z][a-z0-9-]{0,47}-\d{8}-[a-f0-9]{6}$/;
const SLUG=/^[a-z][a-z0-9-]{0,47}$/;
const now=()=>new Date().toISOString();

function writeJson(file,value){
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  const tmp=`${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp,JSON.stringify(value,null,2)+'\n',{mode:0o600});
  fs.renameSync(tmp,file);
}
function withLock(fn){
  const dir=path.join(runsDir(),'.lock');
  fs.mkdirSync(runsDir(),{recursive:true,mode:0o700});
  const deadline=Date.now()+3000;
  for(;;){
    try{fs.mkdirSync(dir);break}
    catch(error){
      if(error.code!=='EEXIST')throw error;
      const age=Date.now()-(fs.statSync(dir,{throwIfNoEntry:false})?.mtimeMs??Date.now());
      if(age>LOCK_STALE_MS){fs.rmSync(dir,{recursive:true,force:true});continue}
      if(Date.now()>deadline)throw Error('Workflow state is busy; try again');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);
    }
  }
  try{return fn()}finally{fs.rmSync(dir,{recursive:true,force:true})}
}

// Definitions -------------------------------------------------------------
export function installWorkflow(file){
  const definition=readWorkflowFile(file);
  const target=path.join(workflowsDir(),`${definition.slug}.yaml`);
  fs.mkdirSync(workflowsDir(),{recursive:true,mode:0o700});
  fs.copyFileSync(file,target);
  return {slug:definition.slug,title:definition.title,path:target};
}
export function listWorkflows(){
  const dir=workflowsDir(),items=[],errors=[];
  for(const name of fs.existsSync(dir)?fs.readdirSync(dir).sort():[]){
    if(!name.endsWith('.yaml'))continue;
    try{const d=readWorkflowFile(path.join(dir,name));items.push({slug:d.slug,title:d.title,description:d.description||'',nodes:d.nodes.length,steps:allSteps(d).length,
      inputs:Object.entries(d.inputs||{}).map(([name,spec])=>({name,description:spec.description||'',...(spec.default!==undefined?{default:spec.default}:{})}))})}
    catch(error){errors.push({file:name,error:error.message})}
  }
  return {workflows:items,errors};
}
export function readWorkflow(slug){
  if(!SLUG.test(slug||''))throw Error('Invalid workflow name');
  const file=path.join(workflowsDir(),`${slug}.yaml`);
  if(!fs.existsSync(file))throw Error(`Workflow ${slug} is not installed; run webhelm workflow install FILE`);
  return readWorkflowFile(file);
}

// Runs --------------------------------------------------------------------
const runFile=id=>{
  if(!RUN_ID.test(id||''))throw Error('Invalid workflow run id');
  return path.join(runsDir(),`${id}.json`);
};
export function readRun(id){
  const file=runFile(id);
  if(!fs.existsSync(file))throw Error(`Workflow run ${id} not found`);
  const run=JSON.parse(fs.readFileSync(file,'utf8'));
  if(run.schema!==RUN_SCHEMA)throw Error(`Workflow run ${id} has an unknown format`);
  return run;
}
export function startRun(slug,{inputs={},title,profile,by='agent'}={}){
  const definition=readWorkflow(slug);
  for(const [name,spec] of Object.entries(definition.inputs||{}))
    if(inputs[name]===undefined&&spec.default!==undefined)inputs[name]=spec.default;
  for(const name of Object.keys(inputs))if(!Object.hasOwn(definition.inputs||{},name))throw Error(`Unknown workflow input ${name}`);
  const day=new Date().toISOString().slice(0,10).replaceAll('-','');
  const id=`${slug}-${day}-${randomBytes(3).toString('hex')}`;
  const run={schema:RUN_SCHEMA,id,workflow:slug,title:title||definition.title,profile:profile||'default',
    created_at:now(),updated_at:now(),inputs,definition,steps:{},log:[{at:now(),event:'started',by}]};
  withLock(()=>writeJson(runFile(id),run));
  return planRun(run);
}
export function listRuns(){
  const dir=runsDir(),runs=[];
  for(const name of fs.existsSync(dir)?fs.readdirSync(dir).sort():[]){
    if(!name.endsWith('.json'))continue;
    try{runs.push(planRun(readRun(name.slice(0,-5))))}catch{/* A damaged run must not hide the others. */}
  }
  return runs.sort((a,b)=>b.updated_at.localeCompare(a.updated_at));
}

// Derived state: what is done, what is ready, what waits on the user.
export function planRun(run,at=Date.now()){
  validateWorkflow(run.definition,run.id);
  const record=id=>run.steps[id]||{status:'pending'};
  const finished=id=>['done','skipped'].includes(record(id).status);
  const nodeDone=node=>node.steps.every(s=>finished(s.id));
  const byId=new Map(run.definition.nodes.map(n=>[n.id,n]));
  const nodes=run.definition.nodes.map(node=>{
    const depsMet=node.needs.every(id=>nodeDone(byId.get(id)));
    const steps=node.steps.map((step,index)=>{
      const r=record(step.id),before=node.parallel?(step.after||[]):index?[node.steps[index-1].id]:[];
      const unlocked=depsMet&&before.every(finished),prev=before.length?{id:before.at(-1)}:null;
      let state=r.status,ready_at;
      if(r.status==='pending'){
        if(!unlocked)state='locked';
        else if(step.kind==='handoff')state='needs_user';
        else if(needsApproval(step)&&!r.approved_at)state='needs_approval';
        else if(step.kind==='wait'&&step.min_days){
          const since=Date.parse((prev&&record(prev.id).updated_at)||run.created_at);
          ready_at=new Date(since+step.min_days*DAY).toISOString();
          state=at<since+step.min_days*DAY?'waiting':'ready';
        }else state='ready';
      }
      return {id:step.id,kind:step.kind,title:step.title,state,
        ...(step.site?{site:step.site}:{}),...(step.skill?{skill:step.skill}:{}),
        ...(step.reason?{reason:step.reason}:{}),...(step.approval?{approval:step.approval}:{}),
        ...(step.platform?{platform:step.platform,action:step.action}:{}),
        ...(ready_at?{ready_at}:{}),...(r.note?{note:r.note}:{}),...(r.by?{by:r.by}:{}),
        ...(r.updated_at?{updated_at:r.updated_at}:{}),...(r.approved_at?{approved_at:r.approved_at}:{}),
        ...(r.queue_id?{queue_id:r.queue_id}:{})};
    });
    const states=steps.map(s=>s.state);
    const state=states.every(s=>['done','skipped'].includes(s))?'done':
      states.some(s=>['failed','blocked'].includes(s))?'blocked':
      states.some(s=>['needs_user','needs_approval'].includes(s))?'needs_user':
      states.some(s=>['running','done','skipped'].includes(s))?'running':
      states.some(s=>s==='ready')?'ready':
      states.some(s=>s==='waiting')?'waiting':'locked';
    return {id:node.id,title:node.title,state,needs:node.needs,steps};
  });
  const steps=nodes.flatMap(n=>n.steps),done=steps.filter(s=>['done','skipped'].includes(s.state)).length;
  return {id:run.id,workflow:run.workflow,title:run.title,profile:run.profile,created_at:run.created_at,updated_at:run.updated_at,
    state:done===steps.length?'done':nodes.some(n=>n.state==='blocked')?'blocked':nodes.some(n=>n.state==='needs_user')?'needs_user':'running',
    progress:{done,total:steps.length},nodes,
    // Script mode: how many of the steps an agent or a script does are Actions.
    automation:{scripted:steps.filter(s=>s.kind==='action').length,total:steps.filter(s=>['action','agent'].includes(s.kind)).length},
    needs_user:steps.filter(s=>['needs_user','needs_approval'].includes(s.state)).map(s=>s.id),
    ready:steps.filter(s=>s.state==='ready').map(s=>s.id)};
}

// The agent's view: full instructions for each step it can take now.
export function nextSteps(id){
  const run=readRun(id),plan=planRun(run),defs=new Map(allSteps(run.definition).map(x=>[x.step.id,x]));
  const pick=state=>plan.nodes.flatMap(n=>n.steps.filter(s=>s.state===state).map(s=>({node:n.id,...defs.get(s.id).step,state})));
  return {id,state:plan.state,progress:plan.progress,ready:pick('ready').map(s=>withConfig(run,s)),running:pick('running'),
    waiting_on_user:[...pick('needs_user'),...pick('needs_approval')].map(s=>({node:s.node,id:s.id,title:s.title,state:s.state,reason:s.reason})),
    waiting:plan.nodes.flatMap(n=>n.steps.filter(s=>s.state==='waiting').map(s=>({id:s.id,title:s.title,ready_at:s.ready_at})))};
}
function withConfig(run,step){
  if(step.kind!=='action'||!step.config)return step;
  try{return {...step,config:resolveTemplates(step.config,templateContext(run))}}
  catch(error){return {...step,config_error:error.message}}
}
export const templateContext=run=>({inputs:run.inputs,steps:Object.fromEntries(Object.entries(run.steps).map(([k,v])=>[k,{output:v.output}]))});

// Changes -----------------------------------------------------------------
// actor 'agent' comes from the CLI; actor 'user' only from a user-owned
// Extension Advance tab through the daemon. Hand-offs and approvals are the
// user's: the agent can never complete or approve them.
const AGENT_STATUSES=new Set(['running','done','failed','blocked','skipped','pending']);
export function updateStep(id,stepId,{status,output,note,queue_id,actor}){
  if(!['agent','user'].includes(actor))throw Error('Unknown workflow actor');
  return withLock(()=>{
    const run=readRun(id),plan=planRun(run);
    const step=allSteps(run.definition).find(x=>x.step.id===stepId)?.step;
    if(!step)throw Error(`Step ${stepId} is not in workflow run ${id}`);
    const view=plan.nodes.flatMap(n=>n.steps).find(s=>s.id===stepId);
    const record={...(run.steps[stepId]||{status:'pending'})};
    if(status==='approved'){
      if(actor!=='user')throw Error('Only the user can approve a step, in Extension Advance → Workflows');
      if(!needsApproval(step))throw Error(`Step ${stepId} needs no approval`);
      if(view.state!=='needs_approval')throw Error(`Step ${stepId} is ${view.state}, not waiting for approval`);
      record.approved_at=now();record.approved_by='user';
    }else{
      if(!AGENT_STATUSES.has(status))throw Error(`Unknown step status ${status}`);
      if(step.kind==='handoff'&&actor!=='user')throw Error(`Step ${stepId} is the user's to do (${step.reason}); only the user can mark it in Extension Advance → Workflows`);
      if(actor==='user'&&!(step.kind==='handoff'||status==='pending'))throw Error('From the Extension, the user can only finish a hand-off or reopen a step');
      if(status==='pending'){
        if(record.status==='pending')throw Error(`Step ${stepId} is already open`);
        if(step.kind==='handoff'&&actor!=='user')throw Error('Only the user can reopen a hand-off');
        // A reopened write must be approved again before it can run again.
        delete record.output;delete record.queue_id;delete record.approved_at;delete record.approved_by;
      }else{
        if(['done','skipped'].includes(record.status)&&status!=='pending')throw Error(`Step ${stepId} is already ${record.status}; reopen it first`);
        const allowed=view.state==='ready'||view.state==='running'||view.state==='needs_user'&&actor==='user'||
          (['failed','blocked'].includes(view.state)&&['running','failed','blocked','done','skipped'].includes(status));
        if(!allowed)throw Error(`Step ${stepId} is ${view.state}; it cannot become ${status} yet`);
        if(status==='skipped'&&needsApproval(step)&&!record.approved_at)throw Error(`Step ${stepId} needs the user's approval; it cannot be skipped by the agent`);
        if(['blocked','failed','skipped'].includes(status)&&!(typeof note==='string'&&note.trim()))throw Error(`A ${status} step needs --note saying why`);
      }
      record.status=status;
      if(output!==undefined)record.output=output;
      if(queue_id!==undefined)record.queue_id=queue_id;
    }
    if(note!==undefined){if(typeof note!=='string'||note.length>2000)throw Error('note must be at most 2000 characters');record.note=note}
    record.by=actor;record.updated_at=now();
    run.steps[stepId]=record;run.updated_at=now();
    run.log=[...run.log,{at:now(),step:stepId,event:status,by:actor,...(note?{note}:{})}].slice(-LOG_LIMIT);
    writeJson(runFile(id),run);
    return planRun(run);
  });
}
// A whole-run change under the lock, logged as one event.
export function mutateRun(id,fn){
  return withLock(()=>{
    const run=readRun(id);
    const {event,note,value}=fn(run)||{};
    validateWorkflow(run.definition,id);
    run.updated_at=now();
    run.log=[...run.log,{at:now(),event:event||'changed',by:'agent',...(note?{note}:{})}].slice(-LOG_LIMIT);
    writeJson(runFile(id),run);
    return {...value,run:planRun(run)};
  });
}
export function removeRun(id){
  return withLock(()=>{readRun(id);fs.rmSync(runFile(id));return {id,removed:true}});
}
