// `webhelm workflow` — the agent side of cross-site Workflows (Skill mode).
// The agent reads `next`, does each ready step (an Action, a Session or another
// Skill) and records the result. Hand-offs and approvals happen only in
// Extension Advance → Workflows; this CLI refuses them.
import fs from 'node:fs';
import {readWorkflowFile,allSteps} from './workflow-definition.mjs';
import {installWorkflow,listWorkflows,readWorkflow,startRun,listRuns,readRun,planRun,nextSteps,updateStep,removeRun,templateContext} from './workflow-runs.mjs';
import {resolveTemplates} from './workflow-definition.mjs';
import {listPlatforms} from './platforms.mjs';
import {graduateStep,adoptDefinition} from './workflow-graduate.mjs';
import {driveRun} from './workflow-drive.mjs';
import {PROFILE_NAME} from './config-paths.mjs';

const arg=(items,name)=>{const i=items.indexOf(name);return i===-1?undefined:items[i+1]};
const summary=run=>({id:run.id,workflow:run.workflow,title:run.title,state:run.state,progress:run.progress,needs_user:run.needs_user,ready:run.ready,updated_at:run.updated_at});

function jsonOption(args){
  const inline=arg(args,'--output'),file=arg(args,'--output-file');
  if(inline!==undefined&&file!==undefined)throw Error('Use --output or --output-file, not both');
  const source=file!==undefined?fs.readFileSync(file,'utf8'):inline;
  if(source===undefined)return undefined;
  try{return JSON.parse(source)}catch{throw Error('--output must be JSON')}
}
function inputsOption(args){
  const file=arg(args,'--inputs'),inputs=file?JSON.parse(fs.readFileSync(file,'utf8')):{};
  if(inputs===null||typeof inputs!=='object'||Array.isArray(inputs))throw Error('--inputs must be a JSON object file');
  args.forEach((item,i)=>{
    if(item!=='--input')return;
    const pair=args[i+1]||'',eq=pair.indexOf('=');
    if(eq<1)throw Error('--input takes NAME=VALUE');
    inputs[pair.slice(0,eq)]=pair.slice(eq+1);
  });
  return inputs;
}

export async function workflowCommand(args,{runPlatform}){
  const [,command,first,second]=args;
  if(command==='list'&&args.length===2)return {...listWorkflows(),runs:listRuns().map(summary)};
  if(command==='validate'&&args.length===3){
    const d=readWorkflowFile(first),installed=new Set(listPlatforms());
    const warnings=allSteps(d).filter(x=>x.step.kind==='action'&&!installed.has(x.step.platform))
      .map(x=>`step ${x.step.id}: platform ${x.step.platform} is not installed here`);
    return {ok:true,slug:d.slug,title:d.title,nodes:d.nodes.length,steps:allSteps(d).length,warnings};
  }
  if(command==='install'&&args.length===3)return installWorkflow(first);
  if(command==='show'&&args.length===3)return readWorkflow(first);
  if(command==='start'&&first)return startRun(first,{inputs:inputsOption(args),title:arg(args,'--title'),profile:PROFILE_NAME});
  if(command==='status'&&args.length===3)return planRun(readRun(first));
  if(command==='next'&&args.length===3)return nextSteps(first);
  if(command==='remove'&&args.length===3)return removeRun(first);
  if(command==='adopt'&&args.length===3)return adoptDefinition(first);
  if(command==='auto'&&first)return autoRun(first,args,runPlatform);
  // `run RUN` without a step: one agent turn of /webhelm workflow run RUN.
  if(command==='run'&&first&&(!second||second.startsWith('--'))){
    const profile=readRun(first).profile;
    if(profile!==PROFILE_NAME)throw Error(`Run ${first} belongs to Profile ${profile}; pass --profile ${profile}`);
    return driveRun(first,{sessionId:arg(args,'--session-id'),autoRun:()=>autoRun(first,args,runPlatform)});
  }
  if(!first||!second)throw Error(`unknown command: ${args.join(' ')}`);
  if(command==='graduate'){
    const raw=arg(args,'--config');
    const config=raw===undefined?undefined:JSON.parse(fs.existsSync(raw)?fs.readFileSync(raw,'utf8'):raw);
    return graduateStep(first,second,{platform:arg(args,'--platform'),action:arg(args,'--action'),config});
  }
  const note=arg(args,'--note');
  if(command==='begin')return updateStep(first,second,{status:'running',note,actor:'agent'});
  if(command==='done')return updateStep(first,second,{status:'done',output:jsonOption(args),note,actor:'agent'});
  if(command==='block')return updateStep(first,second,{status:'blocked',note,actor:'agent'});
  if(command==='fail')return updateStep(first,second,{status:'failed',note,actor:'agent'});
  if(command==='skip')return updateStep(first,second,{status:'skipped',note,actor:'agent'});
  if(command==='reopen')return updateStep(first,second,{status:'pending',note,actor:'agent'});
  if(command==='run')return runActionStep(first,second,args,runPlatform);
  throw Error(`unknown command: ${args.join(' ')}`);
}

// Runs an action step through the ordinary `platform run` path, so contracts,
// queues, HealAgent and credits behave exactly as they do outside a Workflow.
async function runActionStep(id,stepId,args,runPlatform){
  const run=readRun(id);
  if(run.profile!==PROFILE_NAME)throw Error(`Run ${id} belongs to Profile ${run.profile}; add --profile ${run.profile}`);
  const step=allSteps(run.definition).find(x=>x.step.id===stepId)?.step;
  if(!step)throw Error(`Step ${stepId} is not in workflow run ${id}`);
  if(step.kind!=='action')throw Error(`Step ${stepId} is a ${step.kind} step; do it, then record it with webhelm workflow done`);
  const sid=arg(args,'--session-id');
  if(step.session==='caller'&&!sid)throw Error(`Step ${stepId} needs --session-id SESSION_ID`);
  const config=resolveTemplates(step.config||{},templateContext(run));
  updateStep(id,stepId,{status:'running',actor:'agent'});
  let result;
  try{
    result=await runPlatform(['platform','run',step.platform,step.action,...(sid?['--session-id',sid]:['--auto-session'])],config);
  }catch(error){
    const plan=updateStep(id,stepId,{status:'failed',note:String(error.message).slice(0,2000),actor:'agent'});
    return {ok:false,error:error.message,run:summary(plan)};
  }
  const r=result?.result||{};
  if(r.status==='queued')return {ok:true,queued:true,result,run:summary(updateStep(id,stepId,{status:'running',queue_id:r.queue_id,note:'Queued',actor:'agent'}))};
  if(r.ok===false)return {ok:false,result,run:summary(updateStep(id,stepId,{status:'failed',note:String(r.error||'Action failed').slice(0,2000),actor:'agent'}))};
  // An Action can finish cleanly yet report that the site stopped it.
  const value=r.value&&typeof r.value==='object'?r.value:{};
  if(value.ok===false||['blocked','failed'].includes(r.status)||['blocked','failed'].includes(value.status)){
    const note=[value.status||r.status||'blocked',value.reason||r.reason].filter(Boolean).join(': ');
    return {ok:false,result,run:summary(updateStep(id,stepId,{status:'blocked',output:r.value,note:note.slice(0,2000),actor:'agent'}))};
  }
  let output=r.value;
  if(output===undefined&&typeof r.stdout==='string'){try{output=JSON.parse(r.stdout)}catch{output=r.stdout.slice(0,20000)}}
  return {ok:true,result,run:summary(updateStep(id,stepId,{status:'done',output,actor:'agent'}))};
}

// Script mode: run every ready action step in order, feeding each output to
// the next through templates. Stops at anything that is not a script's to do:
// a hand-off, a step waiting for approval, an agent step, a wait, a queued or
// blocked Action, or --max steps.
async function autoRun(id,args,runPlatform){
  const max=Number(arg(args,'--max')??20);
  if(!Number.isSafeInteger(max)||max<1||max>100)throw Error('--max must be 1..100');
  const sid=arg(args,'--session-id'),ran=[];
  const stop=(reason,extra={})=>{
    const next=nextSteps(id);
    return {id,stopped:reason,ran,...extra,progress:next.progress,
      agent_steps:next.ready.filter(s=>s.kind!=='action').map(s=>s.id),
      waiting_on_user:next.waiting_on_user.map(s=>s.id),waiting:next.waiting.map(s=>s.id)};
  };
  for(let i=0;i<max;i++){
    const run=readRun(id),plan=planRun(run);
    const defs=new Map(allSteps(run.definition).map(x=>[x.step.id,x.step]));
    const step=plan.ready.map(s=>defs.get(s)).find(s=>s.kind==='action'&&(s.session!=='caller'||sid));
    if(!step)return stop(plan.state==='done'?'done':'no_action_ready');
    const result=await runActionStep(id,step.id,args,runPlatform);
    ran.push({step:step.id,ok:result.ok===true,...(result.queued?{queued:true}:{})});
    if(result.queued)return stop('queued');
    if(!result.ok)return stop('step_stopped',{error:result.error||result.run?.state});
  }
  return stop('max_steps');
}
