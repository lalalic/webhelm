// Session Exec helpers for cross-site Workflows: the same agent operations as
// `webhelm workflow`, plus here(), which knows the page this Session is on.
// They are added only to ordinary Session Exec, never to Platform Actions or a
// HealAgent's borrowed Session. Hand-offs and approvals stay the user's: the
// shared updateStep refuses them for the agent.
import {listRuns,readRun,planRun,nextSteps,updateStep} from '../../workflow-runs.mjs';

const MAX_OUTPUT=200_000;
const summary=run=>({id:run.id,workflow:run.workflow,title:run.title,state:run.state,progress:run.progress,needs_user:run.needs_user,ready:run.ready});
const hostOf=url=>{try{const u=new URL(url);return ['http:','https:'].includes(u.protocol)?u.hostname.replace(/^www\./,''):null}catch{return null}};

// Open steps whose site is this host or a parent domain of it.
export function stepsForHost(plan,host){
  if(!host)return [];
  return plan.nodes.flatMap(node=>node.steps.filter(step=>{
    const site=step.site&&hostOf(step.site);
    return site&&!['done','skipped','locked'].includes(step.state)&&(host===site||host.endsWith('.'+site));
  }).map(step=>({node:node.id,node_title:node.title,...step})));
}

function options(value){
  if(value===undefined)return {};
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Workflow helper options must be an object');
  for(const key of Object.keys(value))if(!['output','note'].includes(key))throw Error(`Unknown Workflow helper option ${key}`);
  if(value.output!==undefined){
    let json;
    try{json=JSON.stringify(value.output)}catch{throw Error('Workflow output must be JSON')}
    if(json===undefined||json.length>MAX_OUTPUT)throw Error('Workflow output must be JSON of at most 200000 characters');
    value={...value,output:JSON.parse(json)};
  }
  return value;
}

export function workflowHelpers(pageInfo){
  const record=status=>async(runId,stepId,opts)=>summary(updateStep(runId,stepId,{status,...options(opts),actor:'agent'}));
  return {
    'workflow.list':async()=>listRuns().map(summary),
    'workflow.status':async runId=>planRun(readRun(runId)),
    'workflow.next':async runId=>nextSteps(runId),
    'workflow.here':async runId=>{
      const {url}=await pageInfo();
      const host=hostOf(url);
      return {url,host,steps:stepsForHost(planRun(readRun(runId)),host)};
    },
    'workflow.begin':record('running'),
    'workflow.done':record('done'),
    'workflow.block':record('blocked'),
    'workflow.fail':record('failed'),
    'workflow.skip':record('skipped'),
  };
}

export const WORKFLOW_HELPER_NAMES=Object.freeze(['list','status','next','here','begin','done','block','fail','skip']);

// Copy descriptors so getters such as target_id stay live, then add the
// Workflow functions for this one ordinary Session Exec.
export function withWorkflowHelpers(helpers){
  const extended=Object.defineProperties({},Object.getOwnPropertyDescriptors(helpers));
  return Object.assign(extended,workflowHelpers(()=>helpers.page_info()));
}
