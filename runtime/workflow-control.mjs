// Daemon side of Extension Advance → Workflows. Requests reach here only
// through the control mailbox from a user-owned Advance tab or the side
// panel, so they are the user's own: starting a run from an installed
// workflow, approving a step that writes, finishing a hand-off, reopening.
import {listRuns,listWorkflows,startRun,updateStep} from './workflow-runs.mjs';
import {PROFILE_NAME} from './config-paths.mjs';

const view=extra=>({workflows:listWorkflows().workflows,runs:listRuns(),...extra});

export function workflowControl({action,runId,stepId,note,start}){
  if(action==='workflows-list')return view();
  if(action==='workflows-start'){
    const inputs={};
    for(const [name,value] of Object.entries(start?.inputs||{}))if(value!=='')inputs[name]=value;
    const run=startRun(start?.slug,{inputs,title:start?.title||undefined,profile:PROFILE_NAME,by:'user'});
    return view({started:run.id});
  }
  const status={'workflows-approve':'approved','workflows-handoff-done':'done','workflows-reopen':'pending'}[action];
  if(!status)throw Error('Unknown Workflow action');
  updateStep(runId,stepId,{status,note,actor:'user'});
  return view();
}
