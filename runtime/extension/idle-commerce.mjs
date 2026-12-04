import {t, localizeError} from "./i18n.mjs";
import {api,publicStats} from "./commerce-config.mjs";
import {httpsUrl,loadAdImage} from "./ad-creative.mjs";
const params=new URLSearchParams(location.search);
if(params.get("role")==="idle"&&params.get("workspace")){
 const $=id=>document.getElementById(id),link=$("sponsor-link"),image=$("sponsor-image"),dialog=$("reserve-dialog");
 let generation=0,timer,objectUrl=null,placeholder=true,pending=null,loadingSlots=false;
 let statsCheckedAt=0,stats=null,statsPending=null;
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
 function hide(){generation++;clearTimeout(timer);clearImage();link.hidden=true;$("global-stats").hidden=true;link.removeAttribute("href");image.removeAttribute("src");if(dialog.open)dialog.close()}
 function showPlaceholder(){
  clearImage();placeholder=true;link.dataset.empty="true";link.href="#reserve";image.src=chrome.runtime.getURL(t("placeholder_asset","ad-placeholder.svg"));image.alt=t("reserve_ad_alt","Reserve advertising space");link.hidden=false;
 }
 function showSponsor(url,destination){
  clearImage();objectUrl=url;placeholder=false;link.dataset.empty="false";link.href=destination;image.src=url;image.alt=t("sponsor_alt","Sponsored advertisement");link.hidden=false;
 }
 async function load(){
  hide();if(document.visibilityState!=="visible")return;
  showPlaceholder();const request=generation;void refreshStats(request);
  try{
   const d=await api("slot");if(request!==generation||document.visibilityState!=="visible")return;
   const expiry=Date.parse(d.endsAt);if(!Number.isFinite(expiry)||expiry<=Date.now())return;
   // Legacy text creatives are not rendered. Only approved paid image
   // creatives returned by the existing placement endpoint are eligible.
   const sponsor=d.sponsor;
   if(sponsor?.imageUrl){
    const destination=httpsUrl(sponsor.destination);
    const blob=await loadAdImage(sponsor.imageUrl);
    if(request!==generation||document.visibilityState!=="visible"||Date.now()>=expiry)return;
    const url=URL.createObjectURL(blob);
    const probe=new Image();probe.src=url;
    try{await probe.decode()}catch(e){URL.revokeObjectURL(url);throw e}
    if(request!==generation||document.visibilityState!=="visible"||Date.now()>=expiry){URL.revokeObjectURL(url);return}
    showSponsor(url,destination);
   }
   timer=setTimeout(load,Math.min(expiry-Date.now()+1000,60000));
  }catch{if(request===generation)timer=setTimeout(load,60000)}
 }
 link.addEventListener("click",async e=>{
  if(!placeholder)return; // Same-tab, direct advertiser hyperlink.
  e.preventDefault();if(loadingSlots||dialog.open)return;
  loadingSlots=true;$("slot-status").textContent="";$("pay").disabled=true;dialog.showModal();
  try{
   const d=await api("slots/available");$("week").replaceChildren(...d.weeks.map(w=>new Option(w,w)));
   $("slot-price").textContent=t("slot_price","USD $1 / week · Sandbox",(d.price/100).toFixed(2));
   $("pay").disabled=!d.billingEnabled||!d.weeks.length;
  }catch(e){$("slot-status").textContent=localizeError(e.message)}finally{loadingSlots=false}
 });
 $("close-reserve").onclick=()=>dialog.close();
 $("reserve-form").onsubmit=async e=>{
  e.preventDefault();$("pay").disabled=true;
  try{
   const payload={week:$("week").value,imageUrl:httpsUrl($("image-url").value),destination:httpsUrl($("destination").value)};
   // Reject an invalid or oversized image before requesting checkout.
   await loadAdImage(payload.imageUrl);
   const fingerprint=JSON.stringify(payload);if(pending?.fingerprint!==fingerprint)pending={fingerprint,id:crypto.randomUUID()};
   const d=await api("slot/checkout",{...payload,id:pending.id});const u=new URL(d.checkoutUrl);
   if(u.protocol!=="https:"||u.hostname!=="checkout.stripe.com"||u.username||u.password||u.port)throw Error(t("invalid_payment","Invalid payment link"));
   location.assign(u.href);
  }catch(e){$("slot-status").textContent=localizeError(e.message);$("pay").disabled=false}
 };
 document.addEventListener("visibilitychange",load);window.addEventListener("pagehide",hide);load();
}
