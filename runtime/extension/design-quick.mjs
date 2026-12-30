// Toolbar quick start for Design Mode. One press makes the whole pair:
// - on an AI chat (ChatGPT, Claude, Gemini) the chat stays on the right and a
//   new managed Session opens on the left for that chat's agent;
// - on any other page the user picks a chat; a managed Session reopens the
//   page on the left and a new chat opens on the right.
// The chat composer is prefilled with the Session ID, never sent: the user
// adds what they want and presses Enter, so the page address leaves the
// browser only on the user's own send.
import {t} from './i18n.mjs';

export const AI_SITES = Object.freeze([
  {id:'chatgpt',name:'ChatGPT',hosts:['chatgpt.com','chat.openai.com'],url:'https://chatgpt.com/'},
  {id:'claude',name:'Claude',hosts:['claude.ai'],url:'https://claude.ai/new'},
  {id:'gemini',name:'Gemini',hosts:['gemini.google.com'],url:'https://gemini.google.com/app'},
]);

export function aiSiteFor(url) {
  let host;
  try { const parsed=new URL(url); if(parsed.protocol!=='https:')return null; host=parsed.hostname; }
  catch { return null; }
  return AI_SITES.find(site=>site.hosts.includes(host)) || null;
}

export function aiSiteById(id) { return AI_SITES.find(site=>site.id===id) || null; }

export function designPageUrl(url) {
  try {
    const parsed=new URL(url);
    return /^https?:$/.test(parsed.protocol) && parsed.hostname ? parsed.href : null;
  } catch { return null; }
}

// What the popup offers for the focused Tab.
export function quickChoice(url) {
  const ai=aiSiteFor(url);
  if(ai)return {mode:'chat',site:ai};
  return designPageUrl(url) ? {mode:'page',sites:AI_SITES} : {mode:'none'};
}

export function cliPrefix(profile) {
  return profile && profile!=='default' && /^[a-z][a-z0-9-]{0,19}$/.test(profile)
    ? `webhelm --profile ${profile}` : 'webhelm';
}

export function designPrompt({sessionId,profile='default',pageUrl=null}) {
  if(!/^[a-f0-9]{16}$/.test(sessionId||''))throw Error('Invalid Design Mode Session');
  const cli=cliPrefix(profile);
  return pageUrl
    ? t("design_prompt_page","WebHelm Design Mode is on. The left side is WebHelm Session $1, showing $3; the right side is this chat. Work on the left only through this Session, do not start another one: `$2 session exec $1`, for example `await helpers.snapshot()`. When we finish, run `await helpers.design_mode.exit()`. What I want to do:",sessionId,cli,pageUrl)
    : t("design_prompt_blank","WebHelm Design Mode is on. The left side is WebHelm Session $1, still a blank page; the right side is this chat. Work on the left only through this Session, do not start another one: `$2 session exec $1`. First open the site we are designing with `await helpers.goto_url(URL)`, then look at it with `await helpers.snapshot()`. When we finish, run `await helpers.design_mode.exit()`. What I want to do:",sessionId,cli);
}

// A chat opened from a Workflow run in the side panel: the agent follows that
// run with the slash command, using the Session on the left for its steps.
export const WORKFLOW_CHATS_KEY='webhelm.workflowChats.v1';
export function workflowPrompt({sessionId,profile='default',runId}) {
  if(!/^[a-f0-9]{16}$/.test(sessionId||''))throw Error('Invalid Design Mode Session');
  if(!/^[a-z][a-z0-9-]{0,47}-\d{8}-[a-f0-9]{6}$/.test(runId||''))throw Error('Invalid Workflow run');
  return t("design_prompt_workflow","WebHelm Design Mode is on. The left side is WebHelm Session $1; the right side is this chat. Use the WebHelm skill to continue the workflow run $3: run `$2 workflow run $3 --session-id $1` and do what it returns, then run it again. Do the agent steps only through this Session (`$2 session exec $1`), do not start another one, and record each step with the commands it gives. Stop and tell me when it is waiting on me, blocked or done. Never pay, sign, accept terms or send a message for me.",sessionId,cliPrefix(profile),runId);
}

// Injected into the chat Tab with chrome.scripting. Self-contained: it must
// not use anything from this module. Appends to an existing draft.
export async function fillComposer(text) {
  const selectors=['#prompt-textarea[contenteditable="true"]','div.ProseMirror[contenteditable="true"]',
    'rich-textarea .ql-editor[contenteditable="true"]','div[contenteditable="true"][role="textbox"]','textarea'];
  const visible=el=>el && el.getClientRects().length>0;
  const find=()=>{for(const s of selectors){for(const el of document.querySelectorAll(s))if(visible(el))return el}return null};
  let box=null;
  for(let i=0;i<80&&!(box=find());i++)await new Promise(r=>setTimeout(r,250));
  if(!box)return {filled:false,reason:'composer not found'};
  box.focus();
  if(box instanceof HTMLTextAreaElement){
    const before=box.value.trim();
    const value=before?before+'\n\n'+text:text;
    const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;
    setter.call(box,value);
    box.dispatchEvent(new Event('input',{bubbles:true}));
    box.setSelectionRange(value.length,value.length);
    return {filled:box.value.includes(text)};
  }
  const range=document.createRange();
  range.selectNodeContents(box);range.collapse(false);
  const selection=getSelection();selection.removeAllRanges();selection.addRange(range);
  const before=box.innerText.trim();
  document.execCommand('insertText',false,(before?'\n\n':'')+text);
  const probe=text.slice(0,24);
  if(!box.innerText.includes(probe)){
    // Some editors ignore execCommand; a paste event is their supported input.
    const data=new DataTransfer();data.setData('text/plain',text);
    box.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
  }
  return {filled:box.innerText.includes(probe)};
}

const sleep=ms=>new Promise(r=>setTimeout(r,ms));

async function isUserTab({chromeApi,manager,daemon,design},tab) {
  if(!Number.isSafeInteger(tab?.id))return false;
  const leased=new Set(daemon.sessions.flatMap(s=>Array.isArray(s.tabIds)?s.tabIds:[s.tabId]));
  if(leased.has(tab.id)||manager.isOwnedTab(tab)||manager.designCompanionTabIds?.has(tab.id))return false;
  if(design.bindings().some(b=>b.tab1_id===tab.id||b.tab2_id===tab.id))return false;
  if(Number.isInteger(tab.groupId)&&tab.groupId>=0){
    const group=await chromeApi.tabGroups.get(tab.groupId).catch(()=>null);
    if(group?.title&&(await manager.configuredWorkspace(group.title))?.entry)return false;
  }
  return true;
}

// Popup → mailbox. The focused Tab is resolved here, never trusted from
// the popup: the popup only names which Tab it saw so a change is refused.
export async function requestQuickDesign({chromeApi,manager,control,design},args={}) {
  await design.reconcile();
  const daemon=await control.status();
  if(!daemon.connected)throw Error('WebHelm daemon is not responding');
  const [tab]=await chromeApi.tabs.query({active:true,lastFocusedWindow:true});
  if(!tab||tab.id!==args.tabId||tab.url!==args.url)
    throw Error('Active tab changed; reopen the WebHelm menu');
  if(!(await isUserTab({chromeApi,manager,daemon,design},tab)))
    throw Error('This tab already belongs to WebHelm; switch to one of your own tabs');
  if(tab.pinned)throw Error('Unpin this tab before entering Design Mode');
  const choice=quickChoice(tab.url);
  if(choice.mode==='chat')
    return control.requestDesign({provider:choice.site.id,companionTabId:tab.id,url:null});
  if(choice.mode==='page'){
    if(!aiSiteById(args.provider))throw Error('Choose ChatGPT, Claude or Gemini');
    return control.requestDesign({provider:args.provider,companionTabId:null,url:designPageUrl(tab.url)});
  }
  throw Error('Open a web page before entering Design Mode');
}

async function waitLoaded(chromeApi,tabId) {
  for(let i=0;i<80;i++){
    const tab=await chromeApi.tabs.get(tabId);
    if(tab.status==='complete')return tab;
    await sleep(250);
  }
  return chromeApi.tabs.get(tabId);
}

// Daemon → Extension after the daemon has started the Session.
export async function attachQuickDesign({chromeApi,manager,control,design},{sessionId,design:req,profile}={}) {
  const site=aiSiteById(req?.provider);
  if(!site)throw Error('Unknown Design Mode chat');
  const daemon=await control.status();
  const session=daemon.sessions.find(s=>s.session_id===sessionId);
  if(!daemon.connected||!session||!Number.isSafeInteger(session.tabId))
    throw Error('Design Mode requires an active leased WebHelm Session');
  let chat,created=false;
  if(Number.isSafeInteger(req.companionTabId)){
    chat=await chromeApi.tabs.get(req.companionTabId).catch(()=>null);
    if(!chat||aiSiteFor(chat.url)?.id!==site.id||!(await isUserTab({chromeApi,manager,daemon,design},chat)))
      throw Error('The chat tab closed or changed; reopen the WebHelm menu');
  }else{
    const agent=await chromeApi.tabs.get(session.tabId);
    // No index and no opener: the new chat must stay outside the managed group.
    chat=await chromeApi.tabs.create({windowId:agent.windowId,url:site.url,active:false});
    created=true;
  }
  try{
    await design.bindSession(sessionId,chat.id);
  }catch(error){
    if(created)await chromeApi.tabs.remove(chat.id).catch(()=>{});
    throw error;
  }
  let fill={filled:false,reason:'scripting unavailable'};
  try{
    await waitLoaded(chromeApi,chat.id);
    const runId=req.workflow?.runId;
    const text=runId?workflowPrompt({sessionId,profile,runId}):designPrompt({sessionId,profile,pageUrl:req.url||null});
    const [result]=await chromeApi.scripting.executeScript({target:{tabId:chat.id},func:fillComposer,args:[text]});
    fill=result?.result||{filled:false,reason:'no result'};
  }catch(error){fill={filled:false,reason:String(error?.message||error)};}
  // The side panel offers "Open chat" for this run while the chat Tab exists.
  if(req.workflow?.runId&&chromeApi.storage?.session){
    const saved=(await chromeApi.storage.session.get(WORKFLOW_CHATS_KEY))[WORKFLOW_CHATS_KEY]||{};
    saved[req.workflow.runId]={tabId:chat.id,sessionId,provider:site.id};
    await chromeApi.storage.session.set({[WORKFLOW_CHATS_KEY]:saved});
  }
  return {session_id:sessionId,tab1_id:session.tabId,tab2_id:chat.id,chat:site.id,
    created_chat:created,prompt_filled:Boolean(fill.filled),...(fill.filled?{}:{fill_error:fill.reason})};
}
