import {api} from "./commerce-config.mjs";
const params=new URLSearchParams(location.search);
if(params.get("role")==="idle"&&params.get("workspace")){
 const $=id=>document.getElementById(id),card=$("sponsor-card"),link=$("sponsor-link");
 let generation=0,timer;
 const opted=()=>{try{return localStorage.getItem("webhelm.adsOptOut")==="1"}catch{return true}};
 function hide(){generation++;clearTimeout(timer);card.hidden=true;link.removeAttribute("href")}
 function placeholder(d){
   card.dataset.empty="true";$("sponsor-label").textContent="Advertising space";
   $("sponsor-title").textContent=d?.reserved?"Reserve a future slot":"Advertise here";
   $("sponsor-body").textContent=Number.isSafeInteger(d?.price)?"USD "+(d.price/100).toFixed(2)+" / week · Prepaid":"Reserve this placement.";
   link.href=chrome.runtime.getURL("advertise.html");link.textContent="Reserve this ad space";card.hidden=false;
 }
 async function load(){
   hide();if(opted()||document.visibilityState!=="visible")return;
   placeholder();const request=generation;
   try{
     const d=await api("slot");if(request!==generation||opted()||document.visibilityState!=="visible")return;
     const expiry=Date.parse(d.endsAt);if(!Number.isFinite(expiry)||expiry<=Date.now())return;
     const sponsor=d.sponsor;
     if(sponsor){
       const destination=new URL(sponsor.destination);if(destination.protocol!=="https:"||destination.username||destination.password)return;
       card.dataset.empty="false";$("sponsor-label").textContent="Sponsored";$("sponsor-title").textContent=sponsor.title;$("sponsor-body").textContent=sponsor.body;link.href=destination.href;link.textContent="Visit sponsor";
     }else placeholder(d);
     timer=setTimeout(load,Math.min(expiry-Date.now()+1000,2147483647));
   }catch{/* An unavailable service leaves a safe local placeholder. */}
 }
 document.addEventListener("visibilitychange",load);window.addEventListener("pagehide",hide);window.addEventListener("storage",load);load();
}
