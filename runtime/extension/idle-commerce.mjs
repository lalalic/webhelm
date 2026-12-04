import {BASE,api} from "./commerce-config.mjs";
const params=new URLSearchParams(location.search);
if(params.get("role")==="idle"&&params.get("workspace")){
 const $=id=>document.getElementById(id),card=$("sponsor-card"),link=$("sponsor-link"),opt=$("sponsor-opt-out");
 $("credits-entry").hidden=false;$("sponsor-setting").hidden=false;
 let generation=0,timer;
 const opted=()=>{try{return localStorage.getItem("webhelm.adsOptOut")==="1"}catch{return true}};
 function hide(){generation++;clearTimeout(timer);card.hidden=true;link.removeAttribute("href")}
 async function load(){
   hide();if(opted()||document.visibilityState!=="visible")return;
   const request=generation;
   try{
     const d=await api("slot");if(request!==generation||opted()||document.visibilityState!=="visible")return;
     const expiry=Date.parse(d.endsAt);if(!Number.isFinite(expiry)||expiry<=Date.now())return;
     const sponsor=d.sponsor;
     if(sponsor){
       const destination=new URL(sponsor.destination);if(destination.protocol!=="https:"||destination.username||destination.password)return;
       $("sponsor-label").textContent="Sponsored";$("sponsor-title").textContent=sponsor.title;$("sponsor-body").textContent=sponsor.body;link.href=destination.href;link.textContent="Visit sponsor";
     }else{
       $("sponsor-label").textContent="Available advertising";$("sponsor-title").textContent=d.reserved?"Reserve a future slot":"Advertise here";
       $("sponsor-body").textContent="USD "+(d.price/100).toFixed(2)+" / week · Prepaid";
       link.href=BASE+"/slot.html";link.textContent="Reserve this ad space";
     }
     card.hidden=false;timer=setTimeout(load,Math.min(expiry-Date.now()+1000,2147483647));
   }catch{hide()}
 }
 opt.checked=opted();opt.onchange=()=>{try{localStorage.setItem("webhelm.adsOptOut",opt.checked?"1":"0")}catch{opt.checked=true}load()};
 document.addEventListener("visibilitychange",load);window.addEventListener("pagehide",hide);window.addEventListener("storage",()=>{opt.checked=opted();load()});load();
}
