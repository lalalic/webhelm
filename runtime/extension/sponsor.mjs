import {t,localizeError} from "./i18n.mjs";
import {ads,productionBilling} from "./commerce-config.mjs";
import {httpsUrl,loadAdImage,validateAdUpload,encodeAdUpload,decodeAdPreview,campaignQuote} from "./ad-creative.mjs";

// Campaign editing is an Advance-only operation. No preview, upload or
// checkout mutates the live Idle placement or generates an impression.
export function createSponsorEditor(){
 const $=id=>document.getElementById(id),image=$("sponsor-image");
 let draft=null,previewGeneration=0,previewing=false,submitting=false,pricing=null,priceGeneration=0,pending=null,loaded=false;
 function showPlaceholder(){
  image.src=new URL(t("placeholder_asset","ad-placeholder.svg"),import.meta.url).href;
  image.alt=t("sponsor_preview_placeholder","Example Idle placement");
  image.dataset.preview="false";
 }
 function showDraft(){
  image.src=draft.url;image.alt=t("ad_preview","Advertisement preview");image.dataset.preview="true";
 }
 function quote(){return campaignQuote($("days").valueAsNumber,$("persons").valueAsNumber,pricing||{},$("start-day").value)}
 function updateBudget(){
  let valid=false;
  try{const q=quote();$("budget").textContent="$"+(q.budgetCents/100).toFixed(2);valid=q.valid}catch{$("budget").textContent="—"}
  let destinationValid=false;try{httpsUrl($("destination").value);destinationValid=true}catch{}
  $("pay").disabled=!draft||previewing||submitting||!productionBilling(pricing)||!valid||!destinationValid;
  for(const id of ["days","persons","start-day","destination","upload-ad","use-url","image-file","preview-url","image-url","cancel-url","close-reserve"])$(id).disabled=submitting;
 }
 for(const id of ["days","persons","start-day","destination"])$(id).oninput=updateBudget;
 async function refreshPricing(){
  const id=++priceGeneration;
  pricing=null;updateBudget();$("slot-status").textContent=t("loading","Loading…");
  try{
   const d=await ads("catalog");campaignQuote(1,1,d);
   if(id!==priceGeneration)return;
   pricing=d;$("start-day").min=d.today;$("start-day").max=new Date(Date.parse(d.today+"T00:00:00Z")+90*86400000).toISOString().slice(0,10);
   if(!$("start-day").value)$("start-day").value=d.today;
   $("persons").max=Math.floor(d.maxBudgetCents/d.unitCents);
   $("slot-price").textContent=t("ad_unit_price","USD $1 / installation / day",(d.unitCents/100).toFixed(2));
   $("budget-hint").textContent=t("ad_budget_range","Budget range: USD $1–$2",(d.minBudgetCents/100).toFixed(2),(d.maxBudgetCents/100).toFixed(2));
   $("slot-status").textContent=productionBilling(d)?"":t("payments_unavailable","Payments are not available yet.");
  }catch(e){if(id===priceGeneration)$("slot-status").textContent=localizeError(e.message)}
  finally{if(id===priceGeneration)updateBudget()}
 }
 async function preview(source){
  if(submitting)return;
  const id=++previewGeneration;previewing=true;updateBudget();$("preview-status").textContent=t("loading","Loading…");
  try{
   const blob=source.file?validateAdUpload(source.file):await loadAdImage(source.imageUrl);
   const url=await decodeAdPreview(blob);
   if(id!==previewGeneration){URL.revokeObjectURL(url);return}
   if(draft)URL.revokeObjectURL(draft.url);
   draft={...source,url};$("url-entry").hidden=true;$("preview-status").textContent="";
   showDraft();
   if(!pricing)void refreshPricing();
  }catch(e){
   if(id===previewGeneration){$("preview-status").textContent=localizeError(e.message);}
  }finally{if(id===previewGeneration){previewing=false;updateBudget()}}
 }
 function clearDraft(){
  previewGeneration++;priceGeneration++;previewing=false;
  if(draft)URL.revokeObjectURL(draft.url);draft=null;
  $("image-file").value="";$("url-entry").hidden=true;$("preview-status").textContent="";$("slot-status").textContent="";
  showPlaceholder();updateBudget();void refreshPricing();
 }
 $("upload-ad").onclick=()=>{$("image-file").value="";$("image-file").click()};
 $("image-file").onchange=()=>{const file=$("image-file").files[0];if(file)void preview({file})};
 $("use-url").onclick=()=>{$("url-entry").hidden=false;$("image-url").focus()};
 $("cancel-url").onclick=()=>{$("url-entry").hidden=true};
 $("preview-url").onclick=()=>{try{void preview({imageUrl:httpsUrl($("image-url").value)})}catch(e){$("preview-status").textContent=localizeError(e.message)}};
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
   await chrome.tabs.create({url:u.href});
   $("slot-status").textContent=t("stripe_return","Return to Advance after checkout.");
  }catch(e){$("slot-status").textContent=localizeError(e.message)}finally{submitting=false;updateBudget()}
 };

 window.addEventListener("pagehide",()=>{previewGeneration++;priceGeneration++;if(draft)URL.revokeObjectURL(draft.url);draft=null});
 showPlaceholder();updateBudget();
 return {activate(){if(!loaded||!pricing){loaded=true;void refreshPricing()}}};
}
