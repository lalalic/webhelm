import {createProfileEditor} from "./profile-editor.mjs";
import {createWorkflowPanel} from "./workflows-panel.mjs";
import {createVaultPanel} from "./vault-panel.mjs";
import {bindSidePanelOpener} from "./side-panel-opener.mjs";
import {createSponsorEditor} from "./sponsor.mjs";
import {SOURCES,WORKFLOWS,categoryTags,groupActions,matchesWorkflow,workflowPlatformCount,matchesSource} from "./action-filters.mjs";
import {platformSummary} from "./platform-summary.mjs";
import {platformInstallState,platformLogo} from "./platform-install-state.mjs";
import {t, localizePage, localizeError} from "./i18n.mjs";
import {api,productionBilling} from "./commerce-config.mjs";
import {usageSeries,localActivityTime,usageRatio} from "./usage.mjs";
localizePage();
const sponsorEditor=createSponsorEditor();
const profileEditor=createProfileEditor((action,name,newName)=>request(action,{name,newName}));
const workflowPanel=createWorkflowPanel(request,{library:true});
const vaultPanel=createVaultPanel((action,vault)=>request(action,vault?{vault}:{}),()=>rpc("vault.status"));
const $=id=>document.getElementById(id);
let items=[],packs=[],selectedTag="",selectedSource="",selectedWorkflow="",busy=false,billingEnabled=false,balanceLoaded=false,pendingTopups=false,lastReceiptCheck=0;
let openedPlatform=null;
const CACHE_KEY="advance.cache.v1";
let setupLoaded=false,setupBusy=false,setupValue=false,setupAgent=null;
let catalogLoaded=false,catalogFresh=false,cacheShown=false,operation="";
async function readCache(){
 try{
  const data=(await chrome.storage.local.get(CACHE_KEY))[CACHE_KEY];
  if(!data||!Number.isFinite(data.savedAt))return;
  if(Array.isArray(data.catalog?.items)&&Array.isArray(data.catalog?.packs)){
   applyCatalog(data.catalog);cacheShown=true;catalogFresh=false;
  }
  if(Number.isSafeInteger(data.wallet?.balance))renderWallet(data.wallet,false);
 }catch{/* A cache miss must not block the page. */}
}
async function saveCache(patch){
 try{
  const prior=(await chrome.storage.local.get(CACHE_KEY))[CACHE_KEY]||{};
  await chrome.storage.local.set({[CACHE_KEY]:{...prior,...patch,savedAt:Date.now()}});
 }catch{/* Cache quota or storage errors are nonfatal. */}
}
function syncLoading(){
 const label=$("loading-state");label.hidden=!busy&&!cacheShown;
 $("loading-spinner").hidden=!busy;
 $("loading-text").textContent=busy?(operation||t("loading","Loading…")):t("cached_data","Cached data · refresh to verify");
 $("actions-panel").setAttribute("aria-busy",String(busy));
 $("usage-panel").setAttribute("aria-busy",String(busy));
}
async function rpc(method,args={}){const r=await chrome.runtime.sendMessage({method,args});if(!r?.ok)throw Error(r?.error?.message||t("runtime_unavailable","Local Runtime unavailable"));return r.result}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let requestTail=Promise.resolve();
function request(action,args={}){
 const task=requestTail.then(()=>requestOne(action,args));
 requestTail=task.catch(()=>{});
 return task;
}
async function requestOne(action,args={}){
 // A closed Advance tab may have left a read request in the daemon mailbox.
 // Wait only for definite mailbox-busy responses; never resubmit an accepted
 // or ambiguous write such as a Stripe Checkout or pack installation.
 const family=action.startsWith("profiles-")?"profiles":action.startsWith("workflows-")?"workflows":action.startsWith("vault-")?"vault":"commerce",profileAction=family!=="commerce";
 let accepted;
 for(let i=0;i<200;i++){
  try{accepted=await rpc(family+".request",{action,...args});break}
  catch(e){if(e.message!=="Another WebHelm operation is already running")throw e;await sleep(300)}
 }
 if(!accepted)throw Error(t("runtime_busy","Local Runtime is busy. Refresh to inspect."));
 const {id}=accepted;
 for(let i=0;i<(profileAction?420:360);i++){const s=await rpc(family+".status");if(s.lastResult?.id===id){if(!s.lastResult.ok)throw Error(s.lastResult.error);return s.lastResult.data}await sleep(300)}
 throw Error(t("request_unconfirmed","Request still unconfirmed. Refresh to inspect before retrying."));
}
async function refresh(){
 catalogFresh=false;cacheShown=catalogLoaded;
 const data=await request("actions-catalog");
 applyCatalog(data);
 catalogFresh=true;cacheShown=false;
 await saveCache({catalog:{items,packs,errors:[],registryErrors:[]}});
 render();
}
function applyCatalog(data){
 if(!Array.isArray(data?.items))throw Error(t("catalog_unavailable","Local catalog did not respond"));
 items=data.items;packs=Array.isArray(data.packs)?data.packs:[];catalogLoaded=true;
 const tags=categoryTags(items,packs);
 if(selectedTag&&!tags.includes(selectedTag))selectedTag="";
 renderTabs(tags);
 renderSources();
 const messages=[...(data.errors||[]).map(e=>[e.platform,e.action,e.error].filter(Boolean).join(" · ")),...(data.registryErrors||[]).map(e=>t("registry_error","Registry: $1",[e.pack,e.error].filter(Boolean).join(" · ")))];
 $("status").textContent=messages.join("\n");
}
async function work(fn,label=""){
 if(busy)return;busy=true;operation=label;syncButtons();render();
 try{await fn()}catch(e){$("status").textContent=localizeError(e.message)}finally{busy=false;operation="";syncButtons();render()}
}
function node(tag,text,cls){const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e}
function renderSources(){
 const nav=$("sources"),publicNav=$("public-source"),workflows=$("workflows");
 if(!nav.children.length)for(const source of SOURCES){
  const button=node("button",source?sourceLabel(source):t("all_tag","All"));button.type="button";button.dataset.source=source;
  button.onclick=()=>{selectedSource=source;renderSources();render()};(source==="Public"?publicNav:nav).append(button);
 }
 for(const button of $("action-filters").querySelectorAll("[data-source]"))button.setAttribute("aria-pressed",String(button.dataset.source===selectedSource));
 const labels={"publish":["publish_workflow","Publish ($1)"],"ai-automation":["ai_automation_workflow","AI Automation ($1)"],"content-creation":["content_creation_workflow","Content Creation ($1)"]};
 if(!workflows.children.length)for(const workflow of WORKFLOWS){
  const button=node("button");button.type="button";button.id=workflow+"-filter";button.dataset.workflow=workflow;
  button.onclick=()=>{selectedWorkflow=selectedWorkflow===workflow?"":workflow;renderSources();render()};
  workflows.append(button);
 }
 for(const button of workflows.children){
  const workflow=button.dataset.workflow;
  button.textContent=t(...labels[workflow],workflowPlatformCount(items,packs,workflow,selectedSource));
  button.setAttribute("aria-pressed",String(workflow===selectedWorkflow));
 }
}
function renderTabs(tags){
 const nav=$("tags");nav.replaceChildren();
 for(const tag of ["",...tags]){
  const button=node("button",tag||t("all_tags","All tags"));button.type="button";button.dataset.tag=tag;
  button.setAttribute("aria-pressed",String(tag===selectedTag));
  button.onclick=()=>{selectedTag=tag;for(const b of nav.querySelectorAll("button"))b.setAttribute("aria-pressed",String(b.dataset.tag===tag));render()};nav.append(button);
 }
}
renderSources();
function platformMetadata(p,platform){return p.platformCatalog?.[platform]}
function showPlatform(platform){
 openedPlatform=platform;
 const meta=packs.find(p=>p.registry==="Official"&&p.platforms.includes(platform))?.platformCatalog?.[platform];
 const actual=items.filter(a=>a.platform===platform);
 const names=new Set(actual.map(a=>a.name));
 const previews=(meta?.actions||[]).filter(a=>!names.has(a.name)).map(a=>({...a,platform,source:"Official",preview:true}));
 $("platform-dialog-title").textContent=actual[0]?.platformName||meta?.title||platform;
 const list=$("platform-dialog-actions");list.replaceChildren();
 for(const a of [...actual,...previews].filter(a=>!selectedWorkflow||(matchesWorkflow(a,selectedWorkflow)&&(matchesSource(a.source,selectedSource)||(selectedSource==="Official"&&a.source==="Override"&&(meta?.actions||[]).some(m=>m.name===a.name)))))){
  const row=node("div",undefined,"action-row"),line=node("div",undefined,"action-line");
  line.append(node("strong",a.title),node("span",a.blocked?t("blocked","Blocked"):a.credits===0?t("free","Free"):t("credit_amount","$1 credits",a.credits),"cost"));
  row.append(line,node("p",sourceLabel(a.source||"Local")+(a.preview?" · "+t("available_install","Available to install"):""),"source"));
  if(a.description)row.append(node("p",a.description));
  if(a.notes)row.append(node("p",a.notes));
  if(a.fields!==undefined||a.media!==undefined){
   const details=node("details",undefined,"action-parameters");
   details.append(node("summary",t("action_parameters","Parameters")));
   if(a.fields&&Object.keys(a.fields).length){
    const fields=node("dl");
    for(const [key,spec] of Object.entries(a.fields)){
     if(!spec||typeof spec!=="object")continue;
     fields.append(node("dt",key+(spec.required?" *":"")),node("dd",[
      spec.type,spec.description||spec.note, Array.isArray(spec.values)?spec.values.join(" | "):"",
      ...["min_chars","max_chars","max_chars_including_tags","max_count","max_chars_each","max_total_chars","minimum","maximum","default"].filter(k=>spec[k]!==undefined).map(k=>k+": "+JSON.stringify(spec[k]))
     ].filter(Boolean).join(" · ")));
    }
    details.append(fields);
   }else if(a.fields)details.append(node("p",t("no_action_parameters","No declared input parameters.")));
   if(a.media){const pre=node("pre",JSON.stringify(a.media,null,2));details.append(pre)}
   row.append(details);
  }
  const tags=node("div",undefined,"card-tags");for(const tag of a.tags.slice(0,3))tags.append(node("span",tag));row.append(tags);
  if(!a.blocked&&!a.preview){
   const command="webhelm platform run "+a.platform+" "+a.name+" --auto-session";
   const button=node("button",t("copy_command","Copy command"));button.onclick=async()=>{try{await navigator.clipboard.writeText(command);button.textContent=t("copied","Copied")}catch{$("status").textContent=t("clipboard_unavailable","Clipboard unavailable")}};button.title=command;row.append(button);
   const helpCommand="webhelm platform run "+a.platform+" "+a.name+" --help";
   const helpButton=node("button",t("copy_help_command","Copy help"));
   helpButton.title=helpCommand;helpButton.onclick=async()=>{try{await navigator.clipboard.writeText(helpCommand);helpButton.textContent=t("copied","Copied")}catch{$("status").textContent=t("clipboard_unavailable","Clipboard unavailable")}};row.append(helpButton);
  }
  list.append(row);
 }
 if(!list.children.length)list.append(node("p",t("no_action_preview","Action preview unavailable. Install the platform to view its Actions."),"empty"));
 if(!$("platform-dialog").open)$("platform-dialog").showModal();
}
$("close-platform-dialog").onclick=()=>$("platform-dialog").close();
$("platform-dialog").addEventListener("close",()=>{openedPlatform=null});
function render(){
 const groups=groupActions(items,packs,{query:$("search").value,source:selectedSource,tag:selectedTag,workflow:selectedWorkflow}),all=new Set([...items.map(a=>a.platform),...packs.flatMap(p=>p.platforms)]);
 $("count").textContent=catalogLoaded?t("platform_count","$1 of $2 platforms",groups.size,all.size):busy?t("loading_platforms","Loading installed platforms…"):t("catalog_unavailable","Local catalog did not respond");
 const results=$("results");results.replaceChildren();
 const title=([platform,g])=>g.actions[0]?.platformName||items.find(a=>a.platform===platform)?.platformName||(g.packs[0]?.platformCatalog?.[platform]?.title)||(g.packs[0]?.platforms.length===1?g.packs[0].title:platform)||platform;
 for(const [platform,g] of [...groups.entries()].sort((a,b)=>title(a).localeCompare(title(b)))){
  const {actions,packs:offers}=g,article=node("article",undefined,"platform-card");article.dataset.platform=platform;
  const name=title([platform,g]),head=node("div",undefined,"platform-head");
  const logo=platformLogo(platform);
  if(logo){
   const mark=node("img",undefined,"platform-mark");mark.alt="";mark.setAttribute("aria-hidden","true");mark.width=44;mark.height=44;
   mark.addEventListener("error",()=>mark.remove(),{once:true});mark.src=chrome.runtime.getURL(logo);head.append(mark);
  }
  const actual=items.filter(a=>a.platform===platform),count=actual.filter(a=>!a.blocked).length;
  const allOffers=packs.filter(p=>p.platforms.includes(platform));
  const hasLocal=allOffers.some(p=>p.registry==="Local")||actual.some(a=>!a.blocked&&(a.source==="Local"||a.source==="Override"));
  const hasOfficial=allOffers.some(p=>p.registry==="Official")||actual.some(a=>!a.blocked&&a.source==="Official");
  const hasPublic=allOffers.some(p=>p.registry==="Public")||actual.some(a=>!a.blocked&&a.source==="Public");
  const heading=node("div",undefined,"platform-heading");heading.append(node("h2",name));
  if(count)heading.append(node("p",count===1?t("one_action","$1 action",count):t("action_count","$1 actions",count)));
  else if(actual.length)heading.append(node("p",t("blocked","Blocked")));
  head.append(heading);article.append(head);
  const description=platformSummary(platform,actual,allOffers);
  const summary=node("p",description,"platform-description");summary.title=description;article.append(summary);
  head.tabIndex=0;head.setAttribute("role","button");head.setAttribute("aria-haspopup","dialog");
  head.onkeydown=e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();showPlatform(platform)}};
  article.onclick=e=>{if(!e.target.closest("button"))showPlatform(platform)};
  const tags=[...new Set([...offers.flatMap(p=>platformMetadata(p,platform)?.tags||p.tags),...actions.flatMap(a=>a.platformTags||[]),...actions.flatMap(a=>a.tags)])].slice(0,3);
  const tagRow=node("div",undefined,"card-tags");for(const tag of tags)tagRow.append(node("span",sourceLabel(tag)));article.append(tagRow);
  const footer=node("div",undefined,"platform-footer"),sources=node("div",undefined,"platform-sources"),controls=node("div",undefined,"pack-controls");
  for(const [source,present] of [["Official",hasOfficial],["Public",hasPublic],["Local",hasLocal]]){
   if(present){const badge=node("span",sourceLabel(source),"platform-source");badge.dataset.source=source;sources.append(badge)}
  }
  footer.append(sources,controls);article.append(footer);
  for(const p of allOffers){
   const state=platformInstallState(p,platform,items),installed=state==="downloaded";
   const version=installed?(p.installedVersion||p.version):p.version;
   const row=node("div",undefined,"pack-row");
   const hint=sourceLabel(p.registry)+" · "+p.title+(p.registry==="Local"?"":" · "+(p.registry==="Official"?version.slice(0,8):"v"+version));
   row.title=hint;
   if(state==="local"||state==="local-unknown"){
    if(allOffers.some(p=>p.registry==="Local"))continue;
    const status=node("span",t("installed","Installed"),"local-install-status");
    status.dataset.pack=p.slug;status.dataset.registry=p.registry;status.dataset.packPlatform=platform;status.dataset.installState=state;
    status.title=t("local_install_hint","Local Actions are present in your checkout; this Official pack is not enabled.");
    row.append(status);controls.append(row);continue;
   }
   const button=node("button",installed?t("remove_pack","Remove"):t("install","Install"));
   button.title=(state==="partial"?t("install_missing","Install missing Actions"):button.textContent)+" · "+hint;
   button.setAttribute("aria-label",button.title);
   if(allOffers.filter(o=>!["local","local-unknown"].includes(platformInstallState(o,platform,items))).length>1)button.textContent+=" "+(p.registry==="Public"?p.title:sourceLabel(p.registry));
   button.dataset.installState=state;
   button.dataset.pack=p.slug;button.dataset.registry=p.registry;button.dataset.packPlatform=platform;button.disabled=busy||!catalogFresh;
   if(installed)button.classList.add("remove-pack");
   button.onclick=()=>{
    if(installed&&!confirm(p.registry==="Local"?t("confirm_remove_local","Permanently delete the local platform folder for $1, including uncommitted files? Downloaded Actions will remain.",name):t("confirm_remove_platform","Remove downloaded Actions for $1? Local custom Actions will remain.",name)))return;
    if(!installed&&p.registry==="Public"&&!confirm(t("confirm_third_party","Install third-party npm code $1? Actions run with local Runtime permissions. Only install packages you trust.",p.slug)))return;
    return work(async()=>{
     catalogFresh=false;cacheShown=catalogLoaded;
     await request(installed?"pack-remove":"pack-install",{slug:p.slug,version:p.version,registry:p.registry,platform});
     await refresh();
    },installed?t("removing_pack","Removing $1…",p.slug):t("downloading","Verifying and downloading $1…",p.slug));
   };
   row.append(button);controls.append(row);
  }
  results.append(article);
 }
 if(openedPlatform&&$("platform-dialog").open)showPlatform(openedPlatform);
 if(catalogLoaded&&!groups.size)results.append(node("p",all.size?t("no_matches","No matching platforms."):t("no_platforms","No platforms found."),"empty"));
}
function syncButtons(){
 syncLoading();
 $("reload").disabled=busy;$("usage-refresh").disabled=busy;$("topup").disabled=busy||!billingEnabled||!balanceLoaded;
}
function renderWallet(data,fresh=true){
 if(data?.available===false){data={...data,balance:null,usage:[],history:[],pending:[]};}
 else if(!Number.isSafeInteger(data?.balance))throw Error(t("balance_unavailable","Local balance unavailable"));
 balanceLoaded=fresh&&data.balance!==null;pendingTopups=fresh&&Array.isArray(data.pending)&&data.pending.length>0;
 $("balance").textContent=data.balance===null?"—":String(data.balance);
 const series=usageSeries(data.usage||[]),max=Math.max(1,...series.map(r=>r.credits));
 $("usage-credits").textContent=String(series.reduce((n,r)=>n+r.credits,0));
 $("usage-runs").textContent=String(series.reduce((n,r)=>n+r.runs,0));
 $("chart-max").textContent=t("credit_amount","$1 credits",max);
 $("chart-start").textContent=series[0].day;
 const chart=$("usage-chart");chart.replaceChildren();
 for(const row of series){
   const col=node("div",undefined,"chart-column");
   const bar=node("div",undefined,"chart-bar");
   bar.style.height=(row.credits/max*100)+"%";
   col.title=t("daily_usage","$1 · $2 credits · $3 runs",row.day,row.credits,row.runs);
   col.setAttribute("aria-label",col.title);col.append(bar);chart.append(col);
 }
 const history=$("history");history.replaceChildren();
 for(const row of (data.history||[])){
  const tr=node("tr");for(const value of [row.platform+"/"+row.action,localActivityTime(row.finished_at||row.created_at),stateLabel(row.state),row.state==="completed"?String(row.credits):"0"])tr.append(node("td",value));
  history.append(tr);
 }
 $("usage-empty").hidden=!!data.history?.length;
}
async function refreshWallet(claim=false){
 balanceLoaded=false;
 let data=await request("credits-status");renderWallet(data);
 if(claim&&data.pending?.length){lastReceiptCheck=Date.now();try{data=await request("credits-refresh");renderWallet(data)}catch(e){$("status").textContent=t("receipt_check","Receipt check: $1",localizeError(e.message))}}
 await saveCache({wallet:{balance:data.balance,usage:data.usage||[],history:(data.history||[]).map(({platform,action,finished_at,created_at,state,credits})=>({platform,action,finished_at,created_at,state,credits}))}});
}
async function refreshStats(){
 const data=await request("stats-status");
 $("usage-local-calls").textContent=usageRatio(data.localUsage);
 $("statistics-note").textContent=t("statistics_notice","Anonymous Action statistics are uploaded automatically every 15 minutes.");
}
let healagentPresets={};
function renderSetup(){
 $("help-improve-actions").checked=setupValue;
 $("help-improve-actions").disabled=setupBusy||!setupLoaded;
 $("setup-refresh").disabled=setupBusy;
 $("global-healagent").disabled=setupBusy||!setupLoaded;
 $("healagent-preset").disabled=setupBusy||!setupLoaded||!Object.keys(healagentPresets).length;
 $("save-healagent").disabled=setupBusy||!setupLoaded;
 $("healagent-instructions").disabled=setupBusy||!setupLoaded;
}
async function setupRequest(action,args={}){
 if(setupBusy)return;
 setupBusy=true;renderSetup();
 $("setup-status").textContent=t("loading","Loading…");
 try{
  const data=await request(action,args);
  if(typeof data?.helpImproveActions!=="boolean")throw Error(t("settings_unavailable","Configuration unavailable. Refresh to verify."));
  if(typeof data.healagentTemplateExample==="string")$("global-healagent").placeholder=data.healagentTemplateExample;
  healagentPresets=data.healagentPresets??{};
  setupValue=data.helpImproveActions;setupAgent=data.healagent??null;setupLoaded=true;
  if(action==="setup-status"||action==="setup-healagent"){
   $("global-healagent").value=data.healagentDisplay??(Array.isArray(setupAgent)?JSON.stringify(setupAgent):setupAgent?.template??"");
   $("healagent-preset").value=Object.keys(healagentPresets).find(k=>healagentPresets[k]===$("global-healagent").value)??"";
   $("global-healagent").dataset.original=$("global-healagent").value;
   $("healagent-instructions").value=setupAgent?.instructions??[setupAgent?.system_prompt,setupAgent?.user_prompt].filter(Boolean).join("\n\n");
   $("healagent-legacy").hidden=!Array.isArray(setupAgent);
  }
  $("setup-status").textContent=action==="setup-status"?"":t("settings_saved","Settings saved.");
 }catch(e){
  setupLoaded=false;
  $("setup-status").textContent=localizeError(e.message);
 }finally{setupBusy=false;renderSetup()}
}
function selectTab(tab){
 for(const name of ["actions","usage","sponsor","setup","profiles","flows","vault"]){
  $(name+"-panel").hidden=name!==tab;
  $(name+"-tab").setAttribute("aria-selected",String(name===tab));
 }
 if(tab==="usage"&&!busy)work(async()=>{try{await refreshWallet(true)}finally{await refreshStats()}});
 if(tab==="sponsor")sponsorEditor.activate();
 if(tab==="setup")setupRequest("setup-status");
 if(tab==="profiles")profileEditor.refresh();
 if(tab==="flows")workflowPanel.refresh();
 if(tab==="vault")vaultPanel.refresh();
}
$("actions-tab").onclick=()=>selectTab("actions");
$("usage-tab").onclick=()=>selectTab("usage");
$("sponsor-tab").onclick=()=>selectTab("sponsor");
$("setup-tab").onclick=()=>selectTab("setup");
$("profiles-tab").onclick=()=>selectTab("profiles");
$("flows-tab").onclick=()=>selectTab("flows");
$("vault-tab").onclick=()=>selectTab("vault");
bindSidePanelOpener($("flows-side"));
$("setup-refresh").onclick=()=>setupRequest("setup-status");
$("help-improve-actions").onchange=e=>setupRequest(e.target.checked?"setup-improve-enable":"setup-improve-disable");
$("healagent-preset").onchange=()=>{
 const value=healagentPresets[$("healagent-preset").value];
 if(typeof value==="string")$("global-healagent").value=value;
};
$("global-healagent").oninput=()=>{
 $("healagent-preset").value=Object.keys(healagentPresets).find(k=>healagentPresets[k]===$("global-healagent").value)??"";
};
$("save-healagent").onclick=()=>{
 try{
  const template=$("global-healagent").value.trim(),instructions=$("healagent-instructions").value;
  const legacy=Array.isArray(setupAgent)&&template===$("global-healagent").dataset.original&&!instructions;
  if(template&&!legacy&&(!template.includes("{system_prompt}")||!template.includes("{user_prompt}")))throw Error();
  setupRequest("setup-healagent",{healagent:template?(legacy?setupAgent:{template,instructions}):null});
 }catch{$("setup-status").textContent=t("invalid_healagent","Choose a starter template or include both prompt placeholders in your command. Leave empty to turn off.");}
};
$("search").addEventListener("input",render);$("reload").onclick=()=>work(async()=>{await refresh();await refreshWallet(true)});
$("usage-refresh").onclick=()=>work(async()=>{try{await refreshWallet(true)}finally{await refreshStats()}});
$("topup").onclick=()=>work(async()=>{
 const d=await request("credits-topup",{cents:100});
 const url=new URL(d.checkoutUrl);if(url.protocol!=="https:"||url.hostname!=="checkout.stripe.com"||url.username||url.password||url.port)throw Error(t("invalid_checkout","Invalid Stripe checkout link"));
 pendingTopups=true;await chrome.tabs.create({url:url.href});$("status").textContent=t("stripe_return","Return to Advance after checkout.");
});
function checkReturned(){if(document.visibilityState==="visible"&&!busy&&(Date.now()-lastReceiptCheck>=30000)){lastReceiptCheck=Date.now();work(()=>refreshWallet(true))}}
document.addEventListener("visibilitychange",checkReturned);window.addEventListener("focus",checkReturned);
setInterval(()=>{if(pendingTopups&&document.visibilityState==="visible"&&!busy&&Date.now()-lastReceiptCheck>=30000)checkReturned()},30000);
work(async()=>{
 await readCache();render();syncLoading();
 const errors=[];
 const health=api("health").then(h=>{billingEnabled=productionBilling(h);$("payment-availability").hidden=billingEnabled}).catch(()=>{});
 try{await refresh()}catch(e){errors.push(t("actions_error","Actions: $1",localizeError(e.message)))}
 try{await refreshWallet(true)}catch(e){errors.push(t("credits_error","Credits: $1",localizeError(e.message)))}
 try{await refreshStats()}catch(e){errors.push(t("stats_error","Statistics: $1",localizeError(e.message)))}
 await health;lastReceiptCheck=Date.now();
 if(errors.length)$("status").textContent=[...errors,$("status").textContent].filter(Boolean).join("\n");
});

function sourceLabel(value){const labels={Official:()=>t("source_official","Official"),Public:()=>t("source_public","Public"),Local:()=>t("source_local","Local"),Override:()=>t("source_override","Override"),Conflict:()=>t("source_conflict","Conflict")};return Object.hasOwn(labels,value)?labels[value]():value;}
function stateLabel(value){const labels={completed:()=>t("state_completed","completed"),failed:()=>t("state_failed","failed"),reserved:()=>t("state_reserved","reserved")};return Object.hasOwn(labels,value)?labels[value]():value;}
