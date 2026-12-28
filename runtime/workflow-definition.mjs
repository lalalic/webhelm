// Cross-site Workflow definitions: one YAML file chains Actions, agent steps,
// user hand-offs and waits across sites. Definitions are data only. They never
// grant permission: hand-off steps are completed by the user in Extension
// Advance, and steps that write need the user's approval there first.
import fs from 'node:fs';
import {parse as parseYaml} from 'yaml';

export const WORKFLOW_SCHEMA='webhelm.workflow/v1';
export const STEP_KINDS=Object.freeze(['action','agent','handoff','wait']);
// What only the user may do. Each hand-off names one so the Extension can say why.
export const HANDOFF_REASONS=Object.freeze(['pay','terms','sign','identity','account','submit','in_person','other']);
// Action names that change something outside the browser need an approval gate.
const WRITE_ACTION=/^(publish|post|send|submit|reply|comment|pay|checkout|buy|order|delete|edit|upload|invite|message)(-|$)/;
const ID=/^[a-z][a-z0-9-]{0,47}$/;
const SLUG=/^[a-z][a-z0-9-]{0,47}$/;
const TEMPLATE=/\{\{\s*([a-z]+)\.([a-zA-Z0-9_.-]+)\s*\}\}/g;
const MAX_TEXT=8192;

const isObject=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const text=(v,max=MAX_TEXT)=>typeof v==='string'&&v.trim().length>0&&v.length<=max;
const optionalText=(v,max=MAX_TEXT)=>v===undefined||text(v,max);

export function parseWorkflowText(source,label='workflow'){
  let value;
  try{value=parseYaml(source,{uniqueKeys:true})}
  catch(error){throw Error(`${label}: invalid YAML: ${error.message}`)}
  return validateWorkflow(value,label);
}
export const readWorkflowFile=file=>parseWorkflowText(fs.readFileSync(file,'utf8'),file);

// Returns a normalized copy; throws one Error that lists every problem found.
export function validateWorkflow(input,label='workflow'){
  const errors=[],fail=message=>errors.push(message);
  if(!isObject(input))throw Error(`${label}: workflow must be a YAML mapping`);
  if(input.schema!==WORKFLOW_SCHEMA)fail(`schema must be ${WORKFLOW_SCHEMA}`);
  if(!SLUG.test(input.slug||''))fail('slug must be 1-48 lowercase letters, digits or hyphens');
  if(!text(input.title,120))fail('title is required (at most 120 characters)');
  if(!optionalText(input.description))fail('description must be text');
  if(input.inputs!==undefined&&!isObject(input.inputs))fail('inputs must be a mapping');
  for(const [name,spec] of Object.entries(input.inputs||{})){
    if(!/^[a-z][a-z0-9_]{0,47}$/.test(name))fail(`input ${name}: invalid name`);
    if(!isObject(spec)||!optionalText(spec.description))fail(`input ${name}: needs a description mapping`);
  }
  const nodes=Array.isArray(input.nodes)?input.nodes:(fail('nodes must be a non-empty list'),[]);
  if(Array.isArray(input.nodes)&&!nodes.length)fail('nodes must be a non-empty list');
  const nodeIds=new Set(),stepIds=new Set();
  for(const [n,node] of nodes.entries()){
    const where=`nodes[${n}]`;
    if(!isObject(node)){fail(`${where} must be a mapping`);continue}
    if(!ID.test(node.id||''))fail(`${where}.id is invalid`);
    else if(nodeIds.has(node.id))fail(`${where}.id ${node.id} is duplicated`);
    else nodeIds.add(node.id);
    if(!text(node.title,120))fail(`${where}.title is required`);
    if(!optionalText(node.description))fail(`${where}.description must be text`);
    if(node.needs!==undefined&&!(Array.isArray(node.needs)&&node.needs.every(x=>typeof x==='string')))fail(`${where}.needs must be a list of node ids`);
    if(node.parallel!==undefined&&typeof node.parallel!=='boolean')fail(`${where}.parallel must be true or false`);
    if(!Array.isArray(node.steps)||!node.steps.length){fail(`${where}.steps must be a non-empty list`);continue}
    for(const [s,step] of node.steps.entries()){
      validateStep(step,`${where}.steps[${s}]`,stepIds,fail);
      if(step?.after===undefined)continue;
      // In a parallel node, after names earlier steps of the same node, so it cannot loop.
      const earlier=node.steps.slice(0,s).map(x=>x?.id);
      if(!node.parallel)fail(`${where}.steps[${s}].after is only for steps of a parallel node`);
      else if(!(Array.isArray(step.after)&&step.after.every(x=>earlier.includes(x))))fail(`${where}.steps[${s}].after must list earlier steps of the same node`);
    }
  }
  for(const node of nodes)for(const need of node?.needs||[])if(!nodeIds.has(need))fail(`node ${node.id} needs unknown node ${need}`);
  if(!errors.length){
    const cycle=findCycle(nodes);
    if(cycle)fail(`nodes form a cycle: ${cycle.join(' -> ')}`);
    for(const node of nodes)for(const step of node.steps)for(const ref of templateRefs(step.config))
      if(ref.scope==='steps'&&!stepIds.has(ref.path.split('.')[0]))fail(`step ${step.id} config references unknown step ${ref.path}`);
      else if(ref.scope==='inputs'&&!Object.hasOwn(input.inputs||{},ref.path.split('.')[0]))fail(`step ${step.id} config references unknown input ${ref.path}`);
      else if(!['steps','inputs'].includes(ref.scope))fail(`step ${step.id} config uses unknown template scope ${ref.scope}`);
  }
  if(errors.length)throw Error(`${label}: ${errors.join('; ')}`);
  return structuredClone({...input,version:input.version??1,nodes:nodes.map(node=>({needs:[],parallel:false,...node}))});
}

function validateStep(step,where,stepIds,fail){
  if(!isObject(step))return fail(`${where} must be a mapping`);
  if(!ID.test(step.id||''))fail(`${where}.id is invalid`);
  else if(stepIds.has(step.id))fail(`${where}.id ${step.id} is duplicated (step ids are unique across the workflow)`);
  else stepIds.add(step.id);
  if(!STEP_KINDS.includes(step.kind))fail(`${where}.kind must be one of ${STEP_KINDS.join(', ')}`);
  if(!text(step.title,160))fail(`${where}.title is required`);
  for(const key of ['instructions','output','until'])if(!optionalText(step[key]))fail(`${where}.${key} must be text`);
  if(step.site!==undefined&&!/^https:\/\/[^\s/]+/.test(step.site))fail(`${where}.site must be an https URL`);
  if(step.skill!==undefined&&!/^[a-z][a-z0-9-]{0,63}$/.test(step.skill))fail(`${where}.skill must be a Skill name`);
  if(step.tools!==undefined&&!(Array.isArray(step.tools)&&step.tools.every(x=>text(x,64))))fail(`${where}.tools must be a list of names`);
  if(step.approval!==undefined&&step.approval!=='user')fail(`${where}.approval may only be "user"`);
  if(step.writes!==undefined&&typeof step.writes!=='boolean')fail(`${where}.writes must be true or false`);
  if(step.kind==='handoff'){
    if(!HANDOFF_REASONS.includes(step.reason))fail(`${where}.reason must be one of ${HANDOFF_REASONS.join(', ')}`);
    if(!text(step.instructions))fail(`${where}: a hand-off needs instructions telling the user what to do`);
    if(step.approval!==undefined)fail(`${where}: a hand-off is done by the user and takes no approval`);
  }else if(step.reason!==undefined)fail(`${where}.reason is only for hand-off steps; paying, terms, signing, identity checks, new accounts and final submissions must be hand-offs`);
  if(step.kind==='action'){
    if(!/^[a-z0-9][a-z0-9-]*$/.test(step.platform||''))fail(`${where}.platform is required`);
    if(!/^[a-z0-9][a-z0-9_-]*$/.test(step.action||''))fail(`${where}.action is required`);
    if(step.config!==undefined&&!isObject(step.config))fail(`${where}.config must be a mapping`);
    if(step.session!==undefined&&!['auto','caller'].includes(step.session))fail(`${where}.session must be auto or caller`);
    if((step.writes||WRITE_ACTION.test(step.action||''))&&step.approval!=='user')fail(`${where}: Action ${step.action} writes outside the browser, so it needs approval: user`);
  }else if(step.config!==undefined||step.platform!==undefined||step.action!==undefined)fail(`${where}: platform, action and config are only for action steps`);
  if(step.kind==='agent'){
    if(!text(step.instructions))fail(`${where}: an agent step needs instructions`);
    if(step.writes&&step.approval!=='user')fail(`${where}: an agent step that writes needs approval: user`);
  }
  if(step.kind==='wait'){
    if(!text(step.until))fail(`${where}: a wait step needs until (what it waits for)`);
    if(step.min_days!==undefined&&!(Number.isInteger(step.min_days)&&step.min_days>=0&&step.min_days<=365))fail(`${where}.min_days must be 0..365`);
    if(step.approval!==undefined)fail(`${where}: a wait step takes no approval`);
  }else if(step.min_days!==undefined)fail(`${where}.min_days is only for wait steps`);
}

function findCycle(nodes){
  const byId=new Map(nodes.map(n=>[n.id,n])),state=new Map(),stack=[];
  const visit=id=>{
    if(state.get(id)===2)return null;
    if(state.get(id)===1)return [...stack.slice(stack.indexOf(id)),id];
    state.set(id,1);stack.push(id);
    for(const need of byId.get(id)?.needs||[]){const c=visit(need);if(c)return c}
    stack.pop();state.set(id,2);return null;
  };
  for(const node of nodes){const c=visit(node.id);if(c)return c}
  return null;
}

export function templateRefs(value,found=[]){
  if(typeof value==='string')for(const m of value.matchAll(TEMPLATE))found.push({scope:m[1],path:m[2]});
  else if(Array.isArray(value))value.forEach(v=>templateRefs(v,found));
  else if(isObject(value))Object.values(value).forEach(v=>templateRefs(v,found));
  return found;
}

const lookup=(root,path)=>path.split('.').reduce((v,key)=>v==null?undefined:v[key],root);
// A value that is exactly one template keeps its type (lists, numbers).
export function resolveTemplates(value,context){
  if(typeof value==='string'){
    const whole=value.match(/^\{\{\s*([a-z]+)\.([a-zA-Z0-9_.-]+)\s*\}\}$/);
    const get=(scope,path)=>{
      const v=lookup(context[scope],path);
      if(v===undefined)throw Error(`template ${scope}.${path} has no value yet`);
      return v;
    };
    if(whole)return structuredClone(get(whole[1],whole[2]));
    return value.replace(TEMPLATE,(_,scope,path)=>{const v=get(scope,path);return typeof v==='string'?v:JSON.stringify(v)});
  }
  if(Array.isArray(value))return value.map(v=>resolveTemplates(v,context));
  if(isObject(value))return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,resolveTemplates(v,context)]));
  return value;
}

export const allSteps=definition=>definition.nodes.flatMap(node=>node.steps.map((step,index)=>({node,step,index})));
export const needsApproval=step=>step.approval==='user';
