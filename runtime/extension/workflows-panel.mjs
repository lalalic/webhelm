// Advance → Workflows lists the installed workflows and starts a run from one;
// the side panel shows the runs, where each can be continued in a ChatGPT,
// Claude or Gemini chat beside a WebHelm Session, or deleted. The buttons here
// are the only way to start, approve, finish a hand-off or delete, so each needs
// a trusted click, and all but a chat need a confirmation.
import {t,localizeError} from "./i18n.mjs";
import {icon} from "./workflow-icons.mjs";

const FINISHED=new Set(["done","skipped"]);
export function stepStateLabel(state){
 const labels={done:()=>t("flow_state_done","Done"),skipped:()=>t("flow_state_skipped","Skipped"),running:()=>t("flow_state_running","In progress"),
  ready:()=>t("flow_state_ready","Ready"),needs_user:()=>t("flow_state_needs_user","Yours to do"),needs_approval:()=>t("flow_state_needs_approval","Needs your approval"),
  waiting:()=>t("flow_state_waiting","Waiting"),locked:()=>t("flow_state_locked","Not started"),blocked:()=>t("flow_state_blocked","Blocked"),failed:()=>t("flow_state_failed","Failed")};
 return Object.hasOwn(labels,state)?labels[state]():state;
}
export function reasonLabel(reason){
 const labels={pay:()=>t("flow_reason_pay","Payment"),terms:()=>t("flow_reason_terms","Agreement"),sign:()=>t("flow_reason_sign","Signature"),
  identity:()=>t("flow_reason_identity","Identity check"),account:()=>t("flow_reason_account","Account"),submit:()=>t("flow_reason_submit","Final submission"),
  in_person:()=>t("flow_reason_in_person","In person"),other:()=>t("flow_reason_other","Your decision")};
 return Object.hasOwn(labels,reason)?labels[reason]():"";
}
// Steps waiting on the user, in workflow order, with their node for context.
export function waitingOnUser(run){
 return run.nodes.flatMap(node=>node.steps.filter(s=>s.state==="needs_user"||s.state==="needs_approval").map(step=>({node,step})));
}

// The step's own site, matched by host or parent domain (seller.example.com
// matches a step on example.com), so the side panel can show what to do here.
export function stepsOnHost(run,host){
 if(!host)return [];
 return run.nodes.flatMap(node=>node.steps.filter(s=>{
  if(!s.site||FINISHED.has(s.state)||s.state==="locked")return false;
  const site=new URL(s.site).hostname.replace(/^www\./,"");
  return host===site||host.endsWith("."+site);
 }).map(step=>({node,step})));
}

// Only inputs the user changed are sent, so a default keeps its own type.
export function changedInputs(workflow,values){
 const inputs={};
 for(const input of workflow.inputs||[]){
  const value=String(values[input.name]??"").trim();
  if(value&&value!==String(input.default??""))inputs[input.name]=value;
 }
 return inputs;
}

const CHATS=[["chatgpt","ChatGPT","GPT"],["claude","Claude","Cl"],["gemini","Gemini","Ge"]];
export function createWorkflowPanel(request,{currentHost=()=>null,library=false,compact=false,chats=null}={}){
 const $=id=>document.getElementById(id);
 // Typed values survive a re-render until the run starts.
 let busy=false,inflight=null,runs=null,workflows=null,opened=null,paired={};const drafts=new Map();
 const node=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e};
 // States are icons; their words are the tooltip and the accessible name.
 const chip=state=>{
  const e=node("span",undefined,"flow-chip");e.dataset.state=state;
  const label=stepStateLabel(state);e.title=label;e.setAttribute("role","img");e.setAttribute("aria-label",label);
  e.append(icon(state));return e;
 };
 // One line of text that never wraps; the full text is on hover.
 const line=(tag,text,cls)=>{const e=node(tag,text,cls);e.title=text;return e};
 function button(label,onClick){
  const b=node("button",label);b.type="button";b.disabled=busy;
  b.onclick=event=>{if(event.isTrusted&&navigator.userActivation.isActive)onClick()};
  return b;
 }
 // An icon button: inside a run's summary a press must not fold the card.
 function iconButton(name,label,onClick,{mark,cls}={}){
  const b=button("",onClick);b.classList.add("flow-icon-button");if(cls)b.classList.add(cls);
  b.title=label;b.setAttribute("aria-label",label);b.append(icon(name,{mark}));
  b.addEventListener("click",event=>event.preventDefault());
  return b;
 }
 function actionButton(run,step){
  if(step.state==="needs_approval")return iconButton("approve",t("flow_approve","Approve"),()=>{
   if(confirm(t("flow_approve_confirm","Approve \"$1\"? The agent may then send or publish what this step describes.",step.title)))void run_("workflows-approve",{runId:run.id,stepId:step.id});
  });
  if(step.state==="needs_user")return iconButton("check",t("flow_done_button","I've done this"),()=>{
   if(confirm(t("flow_done_confirm","Mark \"$1\" as done by you?",step.title)))void run_("workflows-handoff-done",{runId:run.id,stepId:step.id});
  });
  if(["done","skipped","blocked","failed"].includes(step.state))return iconButton("reopen",t("flow_reopen","Reopen"),()=>{
   if(confirm(t("flow_reopen_confirm","Reopen \"$1\"? Any approval for it is cleared.",step.title)))void run_("workflows-reopen",{runId:run.id,stepId:step.id});
  });
  return null;
 }
 function stepRow(run,step,{withNode}={}){
  const row=node("div",undefined,"flow-step");row.dataset.step=step.id;
  const text=node("div",undefined,"flow-step-text");
  text.append(line("strong",step.title));
  const meta=[withNode?.title,reasonLabel(step.reason),step.site?new URL(step.site).hostname:"",step.platform?`${step.platform} · ${step.action}`:"",
   step.state==="waiting"&&step.ready_at?t("flow_ready_at","Can continue from $1",new Date(step.ready_at).toLocaleDateString()):""].filter(Boolean).join(" · ");
  if(meta)text.append(line("span",meta,"flow-meta"));
  if(step.note)text.append(line("span",step.note,"flow-note"));
  row.append(chip(step.state),text);
  const b=actionButton(run,step);if(b)row.append(b);
  return row;
 }
 function workflowCard(workflow){
  const card=node("section",undefined,"flow-def");card.dataset.workflow=workflow.slug;
  const head=node("div",undefined,"flow-head");head.append(node("h2",workflow.title));
  const started=(runs||[]).filter(r=>r.workflow===workflow.slug).length;
  card.append(head,node("span",t("flow_def_meta","$1 nodes · $2 steps · $3 runs",workflow.nodes,workflow.steps,started),"flow-meta"));
  if(workflow.description)card.append(node("p",workflow.description,"flow-description"));
  const form=node("div",undefined,"flow-start"),fields={};
  const field=(name,label,value,placeholder)=>{
   const wrap=node("label"),input=node("input"),key=`${workflow.slug}:${name}`;
   input.name=name;input.value=drafts.has(key)?drafts.get(key):value??"";input.oninput=()=>drafts.set(key,input.value);input.placeholder=placeholder??"";input.maxLength=name==="__title"?120:2000;input.autocomplete="off";
   wrap.append(node("span",label),input);form.append(wrap);fields[name]=input;
  };
  field("__title",t("flow_run_name","Run name"),"",workflow.title);
  for(const input of workflow.inputs||[])field(input.name,input.description||input.name,input.default===undefined?"":String(input.default),input.name);
  form.append(button(t("flow_start","Start a run"),()=>{
   if(!confirm(t("flow_start_confirm","Start a new run of \"$1\"?",workflow.title)))return;
   const values=Object.fromEntries(Object.entries(fields).map(([k,e])=>[k,e.value]));
   const title=values.__title.trim();
   void run_("workflows-start",{start:{slug:workflow.slug,...(title?{title}:{}),inputs:changedInputs(workflow,values)}});
  }));
  card.append(form);
  return card;
 }
 // Tools on a run, all icons: open the chat paired with it, continue it in a
 // new chat (a Design Mode pair: a Session on the left at the next agent
 // step's site and a chat on the right with the prompt filled in, never
 // sent), copy the command an agent continues with, delete the run.
 function copyButton(run){
  const command=`/webhelm workflow run ${run.id}`;
  const b=iconButton("copy",t("flow_copy_command","Copy the agent command: $1",command),()=>{});
  b.onclick=event=>{event.preventDefault();navigator.clipboard.writeText(command).then(()=>{b.title=t("flow_copied","Copied");b.classList.add("flow-done")},()=>{})};
  b.dataset.copy=command;return b;
 }
 function openButton(run){
  const open=paired[run.id];if(!open)return null;
  const name=CHATS.find(([id])=>id===open.provider)?.[1]||open.provider;
  const b=iconButton("open",t("flow_open_chat","Open $1 chat",name),()=>void chats.open(open.tabId));b.dataset.chat="open";return b;
 }
 function chatButtons(run){
  return CHATS.map(([id,name,mark])=>{
   const b=iconButton("chat",t("flow_chat_with","Continue in a new $1 chat",name),()=>void run_("workflows-chat",{runId:run.id,provider:id}),{mark,cls:"flow-chat-start"});
   b.dataset.chat=id;return b;
  });
 }
 function removeButton(run){
  return iconButton("trash",t("flow_remove","Delete run"),()=>{
   if(confirm(t("flow_remove_confirm","Delete the run \"$1\"? Its progress and notes are removed and cannot be restored.",run.title)))void run_("workflows-remove",{runId:run.id});
  },{cls:"flow-remove"});
 }
 function render(){
  $("flows-refresh").disabled=busy;
  if(library){
   const shelf=$("flows-library");shelf.replaceChildren();
   for(const workflow of workflows||[])shelf.append(workflowCard(workflow));
   $("flows-library-empty").hidden=!workflows||workflows.length>0;
  }
  // Advance lists installed workflows only; runs live in the side panel.
  const list=$("flows-list");if(!list)return;list.replaceChildren();
  $("flows-empty").hidden=!runs||runs.length>0;
  // The side panel opens the runs that need this page or the user, else the newest.
  if(compact&&runs&&!opened){
   opened=new Set(runs.filter(r=>stepsOnHost(r,currentHost()).length||waitingOnUser(r).length).map(r=>r.id));
   if(!opened.size&&runs[0])opened.add(runs[0].id);
  }
  for(const run of runs||[]){
   const card=node(compact?"details":"section",undefined,"flow-run");card.dataset.run=run.id;
   const top=compact?node("summary"):card;
   // First line: state, name, then the tools; delete sits beside open.
   const head=node("div",undefined,"flow-head");
   head.append(chip(run.state),line("h2",run.title));
   const tools=node("span",undefined,"flow-tools");
   if(compact&&chats&&run.state!=="done")tools.append(...[openButton(run)].filter(Boolean),...chatButtons(run));
   if(run.state!=="done")tools.append(copyButton(run));
   if(compact)tools.append(removeButton(run));
   head.append(tools);
   // Second line: progress.
   const progress=node("div",undefined,"flow-progress");
   const bar=node("progress");bar.max=run.progress.total;bar.value=run.progress.done;
   const done=t("flow_progress","$1 of $2 steps done",run.progress.done,run.progress.total);
   const scripted=run.automation?.total?t("flow_scripted","$1 of $2 steps scripted",run.automation.scripted,run.automation.total):"";
   const count=node("span",`${run.progress.done}/${run.progress.total}`,"flow-meta flow-count");
   count.title=[done,scripted].filter(Boolean).join(" · ");count.setAttribute("aria-label",count.title);
   progress.append(bar,count);
   top.append(head,progress);
   if(compact){
    card.append(top);card.open=opened.has(run.id);
    card.addEventListener("toggle",()=>{card.open?opened.add(run.id):opened.delete(run.id)});
   }
   const here=stepsOnHost(run,currentHost());
   if(here.length){
    const box=node("div",undefined,"flow-here");
    box.append(line("h3",t("flow_on_this_site","On this site")));
    for(const {node:n,step} of here)box.append(stepRow(run,step,{withNode:n}));
    card.append(box);
   }
   for(const n of run.nodes){
    const details=node("details",undefined,"flow-node");details.dataset.node=n.id;
    if(!FINISHED.has(n.state)&&n.state!=="locked")details.open=n.steps.some(s=>["running","ready","blocked","failed","needs_user","needs_approval"].includes(s.state));
    const summary=node("summary");
    const done=n.steps.filter(s=>FINISHED.has(s.state)).length;
    summary.append(chip(n.state),line("span",n.title),node("span",`${done}/${n.steps.length}`,"flow-meta"));
    details.append(summary);
    for(const step of n.steps)details.append(stepRow(run,step));
    card.append(details);
   }
   list.append(card);
  }
 }
 // A press waits for a background refresh that is still running instead of being dropped.
 async function run_(action,args,opts){
  while(busy){if(opts?.quiet)return;await inflight}
  inflight=runOnce(action,args,opts);
  return inflight;
 }
 async function runOnce(action="workflows-list",args={},{quiet=false}={}){
  const before=JSON.stringify(runs);
  busy=true;if(!quiet){render();$("flows-status").textContent=t("loading","Loading…")}
  let started=null;
  try{
   const data=await request(action,args);
   runs=Array.isArray(data?.runs)?data.runs:[];
   workflows=Array.isArray(data?.workflows)?data.workflows:[];
   started=data?.started||null;
   if(chats)paired=await chats.list(runs.map(r=>r.id)).catch(()=>({}));
   if(started)for(const key of [...drafts.keys()])if(key.startsWith(args.start.slug+":"))drafts.delete(key);
   const chat=data?.chat;
   $("flows-status").textContent=started?t(library?"flow_started_side":"flow_started",library?"Started $1. Follow it in the side panel.":"Started $1",runs.find(r=>r.id===started)?.title||started)
    :chat?(chat.prompt_filled?t("flow_chat_ready","The chat is open beside a WebHelm Session. Check the prompt there and press Enter.")
     :t("flow_chat_nofill","The chat is open, but its box could not be filled. Tell the agent: $1",`/webhelm workflow run ${chat.run_id} --session-id ${chat.session_id}`))
    :data?.removed?t("flow_removed","Run deleted"):"";
   $("flows-status").title=$("flows-status").textContent;
  }catch(error){if(!quiet)$("flows-status").textContent=localizeError(error.message)}
  finally{busy=false;if(!quiet||before!==JSON.stringify(runs))render()}
  if(started)document.querySelector(`[data-run="${started}"]`)?.scrollIntoView({block:"start"});
 }
 $("flows-refresh").onclick=()=>run_();
 if(compact){
  const refresh=$("flows-refresh"),label=t("refresh","Refresh");
  refresh.replaceChildren(icon("refresh"));refresh.title=label;refresh.setAttribute("aria-label",label);refresh.classList.add("flow-icon-button");
 }
 // A quiet refresh keeps what is shown and stays silent if the Runtime is busy.
 return {refresh:({quiet=false}={})=>run_("workflows-list",{},{quiet}),render:()=>{if(!busy)render()}};
}
