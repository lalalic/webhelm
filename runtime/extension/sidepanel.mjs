// Side panel: Workflow progress beside the page the user is working on.
// Steps on the current site are listed first. Requests go through the same
// daemon mailbox as Advance; the service worker accepts them only from this
// tabless side panel document or a user-owned Advance tab.
import {createWorkflowPanel} from "./workflows-panel.mjs";
import {WORKFLOW_CHATS_KEY,aiSiteFor} from "./design-quick.mjs";
import {t,localizePage} from "./i18n.mjs";
localizePage();
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function rpc(method,args={}){const r=await chrome.runtime.sendMessage({method,args});if(!r?.ok)throw Error(r?.error?.message||t("runtime_unavailable","Local Runtime unavailable"));return r.result}
async function request(action,args={}){
 let accepted;
 for(let i=0;i<40;i++){
  try{accepted=await rpc("workflows.request",{action,...args});break}
  catch(e){if(e.message!=="Another WebHelm operation is already running")throw e;await sleep(300)}
 }
 if(!accepted)throw Error(t("runtime_busy","Local Runtime is busy. Refresh to inspect."));
 for(let i=0;i<200;i++){
  const s=await rpc("workflows.status");
  if(s.lastResult?.id===accepted.id){if(!s.lastResult.ok)throw Error(s.lastResult.error);return s.lastResult.data}
  await sleep(300);
 }
 throw Error(t("request_unconfirmed","Request still unconfirmed. Refresh to inspect before retrying."));
}
let host=null;
async function readHost(){
 try{
  const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
  const url=new URL(tab?.url||"");
  host=["http:","https:"].includes(url.protocol)?url.hostname.replace(/^www\./,""):null;
 }catch{host=null}
 panel.render();
}
// A chat opened for a run stays offered while its Tab is still that chat.
const chats={
 async list(ids){
  const saved=(await chrome.storage.session.get(WORKFLOW_CHATS_KEY))[WORKFLOW_CHATS_KEY]||{},found={};
  for(const id of ids){
   const chat=saved[id];if(!chat)continue;
   const tab=await chrome.tabs.get(chat.tabId).catch(()=>null);
   if(tab&&aiSiteFor(tab.url||tab.pendingUrl||"")?.id===chat.provider)found[id]=chat;
  }
  return found;
 },
 async open(tabId){const tab=await chrome.tabs.update(tabId,{active:true});await chrome.windows.update(tab.windowId,{focused:true})},
};
const panel=createWorkflowPanel(request,{currentHost:()=>host,compact:true,chats});
chrome.tabs.onActivated.addListener(readHost);
chrome.tabs.onUpdated.addListener((id,change,tab)=>{if(tab.active&&change.url)readHost()});
await readHost();
await panel.refresh();
// Keep progress current while the panel is open, without taking the mailbox
// from other WebHelm operations or showing their busy errors.
setInterval(()=>{if(document.visibilityState==="visible")panel.refresh({quiet:true})},15000);
