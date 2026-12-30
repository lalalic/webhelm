// Daemon side of Extension Advance → Workflows and the side panel. Requests reach here only
// through the control mailbox from a user-owned Advance tab or the side
// panel, so they are the user's own: starting a run from an installed
// workflow, approving a step that writes, finishing a hand-off, reopening,
// deleting a run, or opening a chat that continues one.
import {listRuns,listWorkflows,startRun,updateStep,removeRun,readRun} from './workflow-runs.mjs';
import {agenda} from './workflow-drive.mjs';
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
  if(action==='workflows-remove'){removeRun(runId);return view({removed:runId})}
  const status={'workflows-approve':'approved','workflows-handoff-done':'done','workflows-reopen':'pending'}[action];
  if(!status)throw Error('Unknown Workflow action');
  updateStep(runId,stepId,{status,note,actor:'user'});
  return view();
}

// Where the left side of a chat for this run opens: the site of the step an
// agent does next, or a blank page. A finished run gets no chat.
export function workflowChatPage(runId){
  if(readRun(runId).profile!==PROFILE_NAME)throw Error('This run belongs to another Profile');
  const next=agenda(runId);
  if(next.status==='done')throw Error('This run is finished');
  const site=next.step?.site;
  try{const url=site&&new URL(site);return url&&/^https?:$/.test(url.protocol)?url.href:null}catch{return null}
}
