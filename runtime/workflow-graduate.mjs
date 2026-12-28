// From agent mode to script mode. A step starts as instructions an agent
// follows; once the user and agent have built a Local Action for it (best in
// Design Mode, on the live site), graduateStep() turns the step into an action
// step in the YAML file, and adoptDefinition() moves a run onto the new file.
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {parseDocument} from 'yaml';
import {parseWorkflowText,allSteps} from './workflow-definition.mjs';
import {readWorkflow,planRun,mutateRun} from './workflow-runs.mjs';

// Rewrites one agent step in place, keeping comments and its instructions.
export function graduateStep(file,stepId,{platform,action,config}){
  if(!/^[a-z0-9][a-z0-9-]*$/.test(platform||'')||!/^[a-z0-9][a-z0-9_-]*$/.test(action||''))throw Error('graduate needs --platform PLATFORM --action ACTION');
  if(config!==undefined&&(config===null||typeof config!=='object'||Array.isArray(config)))throw Error('--config must be a JSON object');
  const source=fs.readFileSync(file,'utf8');
  const definition=parseWorkflowText(source,file);
  const found=allSteps(definition).find(x=>x.step.id===stepId);
  if(!found)throw Error(`Step ${stepId} is not in ${file}`);
  if(found.step.kind!=='agent')throw Error(`Step ${stepId} is a ${found.step.kind} step; only agent steps graduate to Actions`);
  const doc=parseDocument(source,{uniqueKeys:true});
  const where=['nodes',definition.nodes.indexOf(found.node),'steps',found.index];
  doc.setIn([...where,'kind'],'action');
  doc.setIn([...where,'platform'],platform);
  doc.setIn([...where,'action'],action);
  if(config!==undefined)doc.setIn([...where,'config'],doc.createNode(config));
  for(const key of ['skill','tools'])doc.deleteIn([...where,key]);
  const text=doc.toString();
  // The new file must still pass every rule, e.g. a write needs approval: user.
  parseWorkflowText(text,file);
  const tmp=`${file}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp,text);fs.renameSync(tmp,file);
  return {file:path.resolve(file),step:stepId,kind:'action',platform,action};
}

// Moves a run onto the installed definition. Every recorded step must still
// exist. A step whose kind, Action or config changed loses its approval,
// because the user approved the old act, and if unfinished it is reopened.
export function adoptDefinition(runId){
  return mutateRun(runId,run=>{
    const next=readWorkflow(run.workflow);
    const before=new Map(allSteps(run.definition).map(x=>[x.step.id,x.step]));
    const after=new Map(allSteps(next).map(x=>[x.step.id,x.step]));
    const missing=Object.keys(run.steps).filter(id=>!after.has(id));
    if(missing.length)throw Error(`The installed workflow no longer has recorded steps: ${missing.join(', ')}`);
    const changed=[];
    for(const [id,record] of Object.entries(run.steps)){
      const a=before.get(id),b=after.get(id);
      if(a&&a.kind===b.kind&&a.platform===b.platform&&a.action===b.action&&JSON.stringify(a.config??null)===JSON.stringify(b.config??null))continue;
      changed.push(id);
      delete record.approved_at;delete record.approved_by;
      if(!['done','skipped'].includes(record.status)){record.status='pending';delete record.queue_id}
    }
    run.definition=next;
    return {event:'adopted',note:changed.length?`Changed steps: ${changed.join(', ')}`:undefined,value:{changed}};
  });
}
