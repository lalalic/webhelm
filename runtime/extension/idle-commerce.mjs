import {t,localizeError,initializeIdleLocale} from "./i18n.mjs";
const localeReady=initializeIdleLocale();
import {idleMessage} from "./idle-bridge.mjs";
import {api,ads,publicStats} from "./commerce-config.mjs";
import {httpsUrl,loadAdImage,validateAdUpload,encodeAdUpload,decodeAdPreview,campaignQuote} from "./ad-creative.mjs";
const params=new URLSearchParams(location.search);
if(params.get("role")==="idle"&&params.get("workspace")){
 const $=id=>document.getElementById(id),area=$("sponsor-area"),link=$("sponsor-link"),image=$("sponsor-image"),panel=$("reserve-panel");
 let generation=0,timer,objectUrl=null,pending=null,viewTimer=null;
 let statsCheckedAt=-Infinity,stats=null,statsPending=null,localStats=null,localStatsPending=null,visibleEvents=new Set();
 let draft=null,previewGeneration=0,previewing=false,submitting=false,pricing=null,priceGeneration=0;
 const visible=()=>document.visibilityState==="visible";
 function quote(){return campaignQuote($("days").valueAsNumber,$("persons").valueAsNumber,pricing||{},$("start-day").value)}
 function updateBudget(){
  let valid=false;
  try{const q=quote();$("budget").textContent="$"+(q.budgetCents/100).toFixed(2);valid=q.valid}catch{$("budget").textContent="—"}
  let destinationValid=false;try{httpsUrl($("destination").value);destinationValid=true}catch{}
  $("pay").disabled=!draft||previewing||submitting||pricing?.billingEnabled!==true||!valid||!destinationValid;
  for(const id of ["days","persons","start-day","destination","upload-ad","use-url","image-file","preview-url","image-url","cancel-url","close-reserve"])$(id).disabled=submitting;
 }
 for(const id of ["days","persons","start-day","destination"])$(id).oninput=updateBudget;
 async function localAds(method,args={}){const r=await idleMessage(method,args);return r?.ok?r.result:null}
 function scheduleView(sponsor,request){
  if(!sponsor.token||visibleEvents.has(sponsor.token))return;
  const eventId=crypto.randomUUID();
  viewTimer=setTimeout(async()=>{
   if(request!==generation||!visible()||link.hidden||draft||previewing||!$("url-entry").hidden||area.matches(":hover")||!image.complete||!image.naturalWidth)return;
   const rect=image.getBoundingClientRect(),shown=Math.max(0,Math.min(rect.right,innerWidth)-Math.max(rect.left,0))*Math.max(0,Math.min(rect.bottom,innerHeight)-Math.max(rect.top,0));
   if(!rect.width||!rect.height||shown<rect.width*rect.height*.5)return;
   try{const result=await localAds("ads.displayed",{token:sponsor.token,eventId});if(result?.recorded)visibleEvents.add(sponsor.token)}catch{}
  },1000);
 }
 function clearImage(){if(objectUrl){URL.revokeObjectURL(objectUrl);objectUrl=null}}
 function stopRefresh(){generation++;clearTimeout(timer);clearTimeout(viewTimer)}
 function showPlaceholder(){
  clearImage();link.dataset.empty="true";link.dataset.preview="false";link.href="https://webhelm.qili2.com/";link.target="_blank";image.src=new URL(t("placeholder_asset","ad-placeholder.svg"),import.meta.url).href;image.alt=t("promote_alt","WebHelm — You browse. Mission-first agents work. Use this Chrome profile for your everyday browsing.");area.hidden=link.hidden=false;
 }
 function showSponsor(url,destination){
  clearImage();objectUrl=url;link.dataset.empty="false";link.dataset.preview="false";link.href=destination;link.removeAttribute("target");image.src=url;image.alt=t("sponsor_alt","Sponsored advertisement");area.hidden=link.hidden=false;
 }
 function showDraft(){
  clearImage();link.dataset.empty="false";link.dataset.preview="true";link.href="#preview";link.removeAttribute("target");image.src=draft.url;image.alt=t("ad_preview","Advertisement preview");area.hidden=link.hidden=panel.hidden=false;
 }
 function renderStats(){
  $("global-stats").hidden=false;
  for(const [id,value] of [["local-today",localStats?.todayCalls],["local-total",localStats?.totalCalls],["total-calls",stats?.totalCalls],["total-users",stats?.totalUsers]])
   $(id).textContent=Number.isSafeInteger(value)&&value>=0?value.toLocaleString():"—";
 }
 async function refreshLocalStats(){
  if(localStatsPending)return;
  localStatsPending=(async()=>{
   try{
    const r=await idleMessage("stats.local");
    localStats=r?.ok?r.result:null;
   }catch{localStats=null}
   finally{localStatsPending=null;renderStats()}
  })();
  await localStatsPending;
 }
 async function refreshStats(){
  renderStats();void refreshLocalStats();
  if(!statsPending&&Date.now()-statsCheckedAt>=(stats?60000:15000)){
   statsCheckedAt=Date.now();
   statsPending=(async()=>{try{const d=await publicStats();if(!Number.isSafeInteger(d.totalCalls)||d.totalCalls<0||!Number.isSafeInteger(d.totalUsers)||d.totalUsers<0)throw Error("Invalid totals");stats=d}catch{}finally{statsPending=null}})();
  }
  if(statsPending)await statsPending;
  renderStats();
 }
 async function load(){
  stopRefresh();void refreshStats();
  if(!visible()){area.hidden=panel.hidden=true;return}
  const request=generation;
  if(draft){showDraft();void refreshPricing();return}
  if(previewing){area.hidden=link.hidden=false;return}
  panel.hidden=true;showPlaceholder();
  try{
   const d=await api("slot");if(request!==generation||!visible())return;
   let sponsor=d.sponsor,expiry=Date.parse(d.endsAt);
   if(!sponsor){
    const identity=await localAds("ads.identity").catch(()=>null);
    if(identity?.installationId){
     if(request!==generation||draft||previewing)return;
     const assigned=await ads("assign",{installationId:identity.installationId});
     sponsor=assigned.sponsor;if(sponsor)expiry=Date.parse(sponsor.day+"T00:00:00Z")+86400000;
    }
   }
   if(request!==generation||!visible())return;
   if(!Number.isFinite(expiry)||expiry<=Date.now()){timer=setTimeout(load,60000);return}
   if(sponsor?.imageUrl){
    const destination=httpsUrl(sponsor.destination),blob=await loadAdImage(sponsor.imageUrl);
    if(request!==generation||!visible()||Date.now()>=expiry)return;
    const url=await decodeAdPreview(blob);
    if(request!==generation||!visible()||Date.now()>=expiry){URL.revokeObjectURL(url);return}
    showSponsor(url,destination);scheduleView(sponsor,request);
   }
   timer=setTimeout(load,Math.min(expiry-Date.now()+1000,60000));
  }catch{if(request===generation)timer=setTimeout(load,60000)}
 }
 async function refreshPricing(){
  const id=++priceGeneration;
  pricing=null;updateBudget();$("slot-status").textContent=t("loading","Loading…");
  try{
   const d=await ads("catalog");campaignQuote(1,1,d);
   if(id!==priceGeneration||!draft)return;
   pricing=d;$("start-day").min=d.today;$("start-day").max=new Date(Date.parse(d.today+"T00:00:00Z")+90*86400000).toISOString().slice(0,10);
   if(!$("start-day").value)$("start-day").value=d.today;
   $("persons").max=Math.floor(d.maxBudgetCents/d.unitCents);
   $("slot-price").textContent=t("ad_unit_price","USD $1 / person / day · Sandbox",(d.unitCents/100).toFixed(2));
   $("budget-hint").textContent=t("ad_budget_range","Budget range: USD $1–$2",(d.minBudgetCents/100).toFixed(2),(d.maxBudgetCents/100).toFixed(2));
   $("slot-status").textContent="";
  }catch(e){if(id===priceGeneration)$("slot-status").textContent=localizeError(e.message)}
  finally{if(id===priceGeneration)updateBudget()}
 }
 async function preview(source){
  if(submitting)return;
  const id=++previewGeneration;previewing=true;stopRefresh();updateBudget();$("preview-status").textContent=t("loading","Loading…");
  try{
   const blob=source.file?validateAdUpload(source.file):await loadAdImage(source.imageUrl);
   const url=await decodeAdPreview(blob);
   if(id!==previewGeneration){URL.revokeObjectURL(url);return}
   if(draft)URL.revokeObjectURL(draft.url);
   draft={...source,url};$("url-entry").hidden=true;$("preview-status").textContent="";
   if(visible())showDraft();
   void refreshPricing();
  }catch(e){
   if(id===previewGeneration){$("preview-status").textContent=localizeError(e.message);if(!draft)timer=setTimeout(load,60000)}
  }finally{if(id===previewGeneration){previewing=false;updateBudget()}}
 }
 function clearDraft(){
  previewGeneration++;priceGeneration++;previewing=false;pricing=null;
  if(draft)URL.revokeObjectURL(draft.url);draft=null;
  $("image-file").value="";$("url-entry").hidden=true;panel.hidden=true;$("preview-status").textContent="";$("slot-status").textContent="";
  updateBudget();void load();
 }
 $("upload-ad").onclick=()=>{$("image-file").value="";$("image-file").click()};
 $("image-file").onchange=()=>{const file=$("image-file").files[0];if(file)void preview({file})};
 $("use-url").onclick=()=>{$("url-entry").hidden=false;$("image-url").focus()};
 $("cancel-url").onclick=()=>{$("url-entry").hidden=true};
 $("preview-url").onclick=()=>{try{void preview({imageUrl:httpsUrl($("image-url").value)})}catch(e){$("preview-status").textContent=localizeError(e.message)}};
 link.addEventListener("click",e=>{
  if(draft||link.dataset.preview==="true"){e.preventDefault();return}
 });
 $("close-reserve").onclick=()=>{if(!submitting)clearDraft()};
 $("reserve-form").onsubmit=async e=>{
  e.preventDefault();if(submitting||$("pay").disabled||!draft)return;
  submitting=true;updateBudget();$("slot-status").textContent=t("preparing_checkout","Preparing image and checkout…");
  try{
   const {valid,...amounts}=quote();if(!valid)throw Error("Invalid advertising budget");
   const payload={...amounts,destination:httpsUrl($("destination").value)};
   if(draft.file)payload.imageUpload=await encodeAdUpload(draft.file);else payload.imageUrl=draft.imageUrl;
   const fingerprint=JSON.stringify(payload);if(pending?.fingerprint!==fingerprint)pending={fingerprint,id:crypto.randomUUID()};
   const d=await ads("checkout",{...payload,id:pending.id}),u=new URL(d.checkoutUrl);
   if(u.protocol!=="https:"||u.hostname!=="checkout.stripe.com"||u.username||u.password||u.port)throw Error(t("invalid_payment","Invalid payment link"));
   location.assign(u.href);
  }catch(e){$("slot-status").textContent=localizeError(e.message)}finally{submitting=false;updateBudget()}
 };
 document.addEventListener("visibilitychange",()=>{if(!visible())visibleEvents.clear();void load()});
 const usageTimer=setInterval(()=>{if(visible())void refreshStats()},10000);
 window.addEventListener("pagehide",()=>{clearInterval(usageTimer);stopRefresh();previewGeneration++;priceGeneration++;clearImage();if(draft)URL.revokeObjectURL(draft.url);draft=null});
 updateBudget();void localeReady.then(load);
}
