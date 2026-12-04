import {t, localizeError} from "./i18n.mjs";
import {api,ads,publicStats} from "./commerce-config.mjs";
import {httpsUrl,loadAdImage,encodeAdUpload,decodeAdPreview} from "./ad-creative.mjs";
const params=new URLSearchParams(location.search);
if(params.get("role")==="idle"&&params.get("workspace")){
 const $=id=>document.getElementById(id),link=$("sponsor-link"),image=$("sponsor-image"),dialog=$("reserve-dialog");
 let generation=0,timer,objectUrl=null,placeholder=true,pending=null,loadingSlots=false;
 let statsCheckedAt=0,stats=null,statsPending=null;
 let previewUrl=null,previewGeneration=0,submitting=false,billingReady=false,unitCents=2,viewTimer=null,visibleEvents=new Set();
 async function localAds(method,args={}){const r=await chrome.runtime.sendMessage({method,args});return r?.ok?r.result:null}
 function scheduleView(sponsor,request){
  if(!sponsor.token||visibleEvents.has(sponsor.token))return;
  const eventId=crypto.randomUUID();
  viewTimer=setTimeout(async()=>{
   if(request!==generation||document.visibilityState!=="visible"||link.hidden||dialog.open||!image.complete||!image.naturalWidth)return;
   const rect=image.getBoundingClientRect(),visible=Math.max(0,Math.min(rect.right,innerWidth)-Math.max(rect.left,0))*Math.max(0,Math.min(rect.bottom,innerHeight)-Math.max(rect.top,0));
   if(!rect.width||!rect.height||visible<rect.width*rect.height*.5)return;
   try{const result=await localAds("ads.displayed",{token:sponsor.token,eventId});if(result?.recorded)visibleEvents.add(sponsor.token)}catch{/* Retry on a later visible refresh. */}
  },1000);
 }
 function clearPreview(){previewGeneration++;if(previewUrl)URL.revokeObjectURL(previewUrl);previewUrl=null;$("ad-preview").hidden=true;$("ad-preview").removeAttribute("src");$("preview-status").textContent=""}
 function syncSource(){
  const upload=$("image-source").value==="upload";
  $("upload-fields").hidden=!upload;$("url-fields").hidden=upload;
  $("image-file").disabled=!upload||submitting;$("image-file").required=upload;
  $("image-url").disabled=upload||submitting;$("image-url").required=!upload;
  $("image-source").disabled=submitting;$("preview-url").disabled=submitting;
 }
 async function preview(){
  clearPreview();const current=previewGeneration;
  $("preview-status").textContent=t("loading","Loading…");
  try{
   const file=$("image-file").files[0],upload=$("image-source").value==="upload";
   if(upload)await encodeAdUpload(file);
   const blob=upload?file:await loadAdImage($("image-url").value);
   const url=await decodeAdPreview(blob);
   if(current!==previewGeneration){URL.revokeObjectURL(url);return}
   previewUrl=url;$("ad-preview").src=url;$("ad-preview").hidden=false;$("preview-status").textContent="";
  }catch(e){if(current===previewGeneration)$("preview-status").textContent=localizeError(e.message)}
 }
 $("image-source").onchange=()=>{clearPreview();syncSource();if($("image-source").value==="upload"&&$("image-file").files.length)void preview()};
 $("image-file").onchange=()=>void preview();$("image-url").oninput=clearPreview;$("preview-url").onclick=()=>void preview();
 dialog.addEventListener("close",()=>clearPreview());
 syncSource();
 function renderStats(){const panel=$("global-stats");panel.hidden=!stats||document.visibilityState!=="visible";if(stats){$("total-calls").textContent=stats.totalCalls.toLocaleString();$("total-users").textContent=stats.totalUsers.toLocaleString()}}
 async function refreshStats(request){
  if(!statsPending&&Date.now()-statsCheckedAt>=900000){
   statsCheckedAt=Date.now();
   statsPending=(async()=>{try{const d=await publicStats();if(!Number.isSafeInteger(d.totalCalls)||d.totalCalls<0||!Number.isSafeInteger(d.totalUsers)||d.totalUsers<0)throw Error("Invalid totals");stats=d}catch{/* No fabricated fallback. */}finally{statsPending=null}})();
  }
  if(statsPending)await statsPending;
  if(request===generation)renderStats();
 }
 function clearImage(){if(objectUrl){URL.revokeObjectURL(objectUrl);objectUrl=null}}
 function hide(){generation++;clearTimeout(timer);clearTimeout(viewTimer);clearImage();link.hidden=true;$("global-stats").hidden=true;link.removeAttribute("href");image.removeAttribute("src");if(dialog.open)dialog.close()}
 function showPlaceholder(){
  clearImage();placeholder=true;link.dataset.empty="true";link.href="#reserve";image.src=chrome.runtime.getURL(t("placeholder_asset","ad-placeholder.svg"));image.alt=t("reserve_ad_alt","Reserve advertising space");link.hidden=false;
 }
 function showSponsor(url,destination){
  clearImage();objectUrl=url;placeholder=false;link.dataset.empty="false";link.href=destination;image.src=url;image.alt=t("sponsor_alt","Sponsored advertisement");link.hidden=false;
 }
 async function load(){
  if(dialog.open&&document.visibilityState==="visible"){clearTimeout(timer);timer=setTimeout(load,60000);return}
  hide();if(document.visibilityState!=="visible")return;
  showPlaceholder();const request=generation;void refreshStats(request);
  try{
   const d=await api("slot");if(request!==generation||document.visibilityState!=="visible")return;
   let sponsor=d.sponsor,expiry=Date.parse(d.endsAt);
   if(!sponsor){
    const identity=await localAds("ads.identity").catch(()=>null);
    if(identity?.installationId){
     const assigned=await ads("assign",{installationId:identity.installationId});
     sponsor=assigned.sponsor;
     if(sponsor)expiry=Date.parse(sponsor.day+"T00:00:00Z")+86400000;
    }
   }
   if(request!==generation||document.visibilityState!=="visible"||!Number.isFinite(expiry)||expiry<=Date.now())return;
   // Legacy text creatives are not rendered. Only approved paid image
   // creatives returned by the existing placement endpoint are eligible.
   if(sponsor?.imageUrl){
    const destination=httpsUrl(sponsor.destination);
    const blob=await loadAdImage(sponsor.imageUrl);
    if(request!==generation||document.visibilityState!=="visible"||Date.now()>=expiry)return;
    const url=URL.createObjectURL(blob);
    const probe=new Image();probe.src=url;
    try{await probe.decode()}catch(e){URL.revokeObjectURL(url);throw e}
    if(request!==generation||document.visibilityState!=="visible"||Date.now()>=expiry){URL.revokeObjectURL(url);return}
    showSponsor(url,destination);scheduleView(sponsor,request);
   }
   timer=setTimeout(load,Math.min(expiry-Date.now()+1000,60000));
  }catch{if(request===generation)timer=setTimeout(load,60000)}
 }
 link.addEventListener("click",async e=>{
  if(!placeholder)return; // Same-tab, direct advertiser hyperlink.
  e.preventDefault();if(loadingSlots||dialog.open)return;
  loadingSlots=true;billingReady=false;$("slot-status").textContent="";$("pay").disabled=true;dialog.showModal();
  try{
   const d=await ads("catalog");unitCents=d.unitCents;
   if(!Number.isSafeInteger(unitCents)||unitCents<=0)throw Error("Invalid advertising price");
   $("start-day").min=d.today;$("end-day").min=d.today;
   if(!$("start-day").value)$("start-day").value=d.today;
   if(!$("end-day").value)$("end-day").value=new Date(Date.parse(d.today+"T00:00:00Z")+6*86400000).toISOString().slice(0,10);
   $("budget").min=(d.minBudgetCents/100).toFixed(2);$("budget").max=(d.maxBudgetCents/100).toFixed(2);
   $("daily-budget").min=(unitCents/100).toFixed(2);
   $("budget").step=$("daily-budget").step=(unitCents/100).toFixed(2);
   $("slot-price").textContent=t("ad_unit_price","USD $1 / installation-day · Sandbox",(unitCents/100).toFixed(2));
   billingReady=d.billingEnabled===true;$("pay").disabled=!billingReady;
  }catch(e){$("slot-status").textContent=localizeError(e.message)}finally{loadingSlots=false}
 });
 $("close-reserve").onclick=()=>{if(!submitting)dialog.close()};
 dialog.addEventListener("cancel",e=>{if(submitting)e.preventDefault()});
 $("reserve-form").onsubmit=async e=>{
  e.preventDefault();if(submitting||!billingReady)return;submitting=true;$("pay").disabled=true;
  $("close-reserve").disabled=true;syncSource();
  $("slot-status").textContent=t("preparing_checkout","Preparing image and checkout…");
  try{
   const budgetCents=Math.round(Number($("budget").value)*100),dailyCents=Math.round(Number($("daily-budget").value)*100);
   if(!Number.isSafeInteger(budgetCents)||!Number.isSafeInteger(dailyCents)||dailyCents<unitCents||dailyCents>budgetCents||dailyCents%unitCents||budgetCents%unitCents)throw Error("Invalid advertising budget");
   const payload={startDay:$("start-day").value,endDay:$("end-day").value,budgetCents,dailyCents,destination:httpsUrl($("destination").value)};
   let blob;
   if($("image-source").value==="upload"){
    blob=$("image-file").files[0];payload.imageUpload=await encodeAdUpload(blob);
   }else{
    payload.imageUrl=httpsUrl($("image-url").value);blob=await loadAdImage(payload.imageUrl);
   }
   const url=await decodeAdPreview(blob);URL.revokeObjectURL(url);
   const fingerprint=JSON.stringify(payload);if(pending?.fingerprint!==fingerprint)pending={fingerprint,id:crypto.randomUUID()};
   const d=await ads("checkout",{...payload,id:pending.id});const u=new URL(d.checkoutUrl);
   if(u.protocol!=="https:"||u.hostname!=="checkout.stripe.com"||u.username||u.password||u.port)throw Error(t("invalid_payment","Invalid payment link"));
   location.assign(u.href);
  }catch(e){$("slot-status").textContent=localizeError(e.message)}finally{submitting=false;$("close-reserve").disabled=false;syncSource();$("pay").disabled=!billingReady}
 };
 document.addEventListener("visibilitychange",()=>{if(document.visibilityState!=="visible")visibleEvents.clear();load()});window.addEventListener("pagehide",hide);load();
}
