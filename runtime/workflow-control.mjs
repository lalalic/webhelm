// Daemon side of Extension Advance → Workflows. Requests reach here only
// through the control mailbox from a user-owned Advance tab, so they are the
// user's own: approving a step that writes, finishing a hand-off, reopening.
import {listRuns,updateStep} from './workflow-runs.mjs';

export function workflowControl({action,runId,stepId,note}){
  if(action==='workflows-list')return {runs:listRuns()};
  const status={'workflows-approve':'approved','workflows-handoff-done':'done','workflows-reopen':'pending'}[action];
  if(!status)throw Error('Unknown Workflow action');
  updateStep(runId,stepId,{status,note,actor:'user'});
  return {runs:listRuns()};
}
