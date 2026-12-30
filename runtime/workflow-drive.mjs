// `webhelm workflow run RUN`: one turn of an agent following a run to the end.
// It first runs the ready action steps as scripts, then hands back exactly one
// thing to do (an agent step, with its instructions and the outputs it may
// need), or why the run stopped and how to resume. Nothing here polls: the
// agent calls it again after each step, and the user's own step in the side
// panel or Advance is followed by the same command, /webhelm workflow run RUN.
import {allSteps} from './workflow-definition.mjs';
import {readRun,planRun} from './workflow-runs.mjs';

const OUTPUT_LIMIT=4000;
// An outside event (a wait step) is checked at most this often, so one turn
// never loops on "not yet".
export const RECHECK_MS=12*3600*1000;
const brief=value=>{
  const text=JSON.stringify(value);
  return text===undefined||text.length<=OUTPUT_LIMIT?value:{truncated:true,preview:text.slice(0,OUTPUT_LIMIT)};
};

export function resumeCommand(id){return `/webhelm workflow run ${id}`}

// The next thing for the agent, from the run as it stands now.
export function agenda(id,{sessionId,at=Date.now()}={}){
  const run=readRun(id),plan=planRun(run,at);
  const defs=new Map(allSteps(run.definition).map(x=>[x.step.id,x]));
  const base={id,title:run.title,progress:plan.progress,automation:plan.automation,resume:resumeCommand(id)};
  if(plan.state==='done')return {...base,status:'done'};
  const steps=plan.nodes.flatMap(node=>node.steps.map(state=>({node,state,step:defs.get(state.id).step})));
  const stuck=steps.filter(x=>['blocked','failed'].includes(x.state.state));
  const caller=steps.find(x=>x.state.state==='ready'&&x.step.kind==='action'&&x.step.session==='caller'&&!sessionId);
  // A step an earlier turn began comes first, so work is never left half done.
  const work=steps.find(x=>x.state.state==='running'&&x.step.kind==='agent')
    ||steps.find(x=>x.state.state==='ready'&&x.step.kind==='agent');
  const user=steps.filter(x=>['needs_user','needs_approval'].includes(x.state.state));
  const userView=x=>({id:x.step.id,title:x.step.title,node:x.node.title,state:x.state.state,...(x.step.reason?{reason:x.step.reason}:{}),
    ...(x.step.instructions?{instructions:x.step.instructions}:{})});
  const waits=steps.filter(x=>x.step.kind==='wait'&&['ready','running','waiting'].includes(x.state.state));
  const due=waits.find(x=>x.state.state!=='waiting'&&!(x.state.updated_at&&at-Date.parse(x.state.updated_at)<RECHECK_MS));
  if(work){
    const {node,step,state}=work;
    const earlier=Object.fromEntries(Object.entries(run.steps).filter(([,v])=>v.output!==undefined).map(([k,v])=>[k,brief(v.output)]));
    const done=`webhelm workflow done ${id} ${step.id} --output-file FILE --note TEXT`;
    return {...base,status:'agent_step',
      step:{id:step.id,title:step.title,node:node.title,state:state.state,
        ...(step.site?{site:step.site}:{}),...(step.skill?{skill:step.skill}:{}),...(step.tools?{tools:step.tools}:{}),
        instructions:step.instructions,...(step.output?{expected_output:step.output}:{}),
        ...(step.writes?{writes:true,approved_at:run.steps[step.id]?.approved_at}:{})},
      inputs:run.inputs,earlier_outputs:earlier,
      commands:{...(state.state==='ready'?{begin:`webhelm workflow begin ${id} ${step.id}`}:{}),done,
        block:`webhelm workflow block ${id} ${step.id} --note TEXT`,skip:`webhelm workflow skip ${id} ${step.id} --note TEXT`,
        next:`webhelm workflow run ${id}`},
      ...(user.length?{also_waiting_on_user:user.map(userView)}:{}),
      ...(stuck.length?{also_stuck:stuck.map(x=>({id:x.step.id,title:x.step.title,state:x.state.state,note:x.state.note}))}:{})};
  }
  if(due){
    const {node,step,state}=due;
    return {...base,status:'check_wait',step:{id:step.id,title:step.title,node:node.title,until:step.until,
      ...(step.instructions?{instructions:step.instructions}:{}),...(state.note?{note:state.note}:{})},
      commands:{happened:`webhelm workflow done ${id} ${step.id} --note TEXT`,
        not_yet:`webhelm workflow begin ${id} ${step.id} --note TEXT`,next:`webhelm workflow run ${id}`}};
  }
  if(caller)return {...base,status:'session_needed',step:{id:caller.step.id,title:caller.step.title,site:caller.step.site},
    next:`webhelm workflow run ${id} --session-id SESSION_ID`};
  const stuckView=x=>({id:x.step.id,title:x.step.title,state:x.state.state,note:x.state.note});
  if(user.length)return {...base,status:'waiting_on_user',steps:user.map(userView),
    where:'WebHelm side panel or Extension Advance → Workflows',...(stuck.length?{also_stuck:stuck.map(stuckView)}:{})};
  const queued=steps.filter(x=>x.state.state==='running'&&x.step.kind==='action');
  if(queued.length)return {...base,status:'queued',steps:queued.map(x=>({id:x.step.id,title:x.step.title,queue_id:x.state.queue_id}))};
  if(stuck.length)return {...base,status:'blocked',steps:stuck.map(x=>({id:x.step.id,title:x.step.title,state:x.state.state,note:x.state.note}))};
  if(waits.length)return {...base,status:'waiting',steps:waits.map(x=>({id:x.step.id,title:x.step.title,until:x.step.until,
    ...(x.state.ready_at?{ready_at:x.state.ready_at}:{}),...(x.state.note?{note:x.state.note}:{})}))};
  return {...base,status:'stuck',ready:plan.ready};
}

export async function driveRun(id,{sessionId,autoRun}){
  const auto=await autoRun();
  return {...agenda(id,{sessionId}),ran:auto.ran,...(auto.error?{script_error:auto.error}:{})};
}
