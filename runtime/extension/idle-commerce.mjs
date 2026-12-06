import {t,initializeIdleLocale} from "./i18n.mjs";
const localeReady=initializeIdleLocale();
import {idleMessage} from "./idle-bridge.mjs";
import {ads,publicStats,BASE} from "./commerce-config.mjs";
import {httpsUrl,loadAdImage,decodeAdPreview} from "./ad-creative.mjs";
const params=new URLSearchParams(location.search);
if(params.get("role")==="idle"&&params.get("workspace")){
 const $=id=>document.getElementById(id),area=$("sponsor-area"),link=$("sponsor-link"),image=$("sponsor-image");
 let generation=0,timer,objectUrl=null,viewTimer=null,renderedExpires=0;
 let statsCheckedAt=-Infinity,stats=null,statsPending=null,localStats=null,localStatsPending=null,visibleEvents=new Set();
 const visible=()=>document.visibilityState==="visible";
 async function localAds(method,args={}){const r=await idleMessage(method,args);return r?.ok?r.result:null}
 function scheduleView(sponsor,request){
  if(!sponsor.token||visibleEvents.has(sponsor.token))return;
  const eventId=crypto.randomUUID();
  viewTimer=setTimeout(async()=>{
   if(request!==generation||!visible()||link.hidden||!image.complete||!image.naturalWidth)return;
   const rect=image.getBoundingClientRect(),shown=Math.max(0,Math.min(rect.right,innerWidth)-Math.max(rect.left,0))*Math.max(0,Math.min(rect.bottom,innerHeight)-Math.max(rect.top,0));
   if(!rect.width||!rect.height||shown<rect.width*rect.height*.5)return;
   try{const result=await localAds("ads.displayed",{token:sponsor.token,eventId});if(result?.recorded)visibleEvents.add(sponsor.token)}catch{}
  },1000);
 }
 function clearImage(){if(objectUrl){URL.revokeObjectURL(objectUrl);objectUrl=null}}
 function stopRefresh(){generation++;clearTimeout(timer);clearTimeout(viewTimer)}
 function hideContent(){clearImage();renderedExpires=0;area.hidden=link.hidden=true;link.removeAttribute('href');image.removeAttribute('src')}
 function showSponsor(url,destination,kind){
  clearImage();objectUrl=url;link.dataset.empty=kind==='house'?'true':'false';link.href=destination;
  if(kind==='house')link.target='_blank';else link.removeAttribute('target');
  image.src=url;image.alt=kind==='house'?t('promote_alt','WebHelm — You browse. Agents deliver. Use this Chrome profile for your everyday browsing.'):t('sponsor_alt','Sponsored advertisement');area.hidden=link.hidden=false;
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
  if(!visible()){area.hidden=true;return}
  const request=generation;
  if(renderedExpires<=Date.now())hideContent();else area.hidden=false;
  const locale=t("ui_language","en").startsWith("zh")?"zh":"en";
  const house={kind:"house",imageUrl:BASE+"/api/v2/house-image?locale="+locale,destination:"https://webhelm.qili2.com/"};
  const current=()=>request===generation&&visible();
  async function render(sponsor,expiry){
   const destination=httpsUrl(sponsor.destination),blob=await loadAdImage(sponsor.imageUrl,{officialHouse:sponsor.kind==="house"});
   if(!current()||Date.now()>=expiry)return;
   const url=await decodeAdPreview(blob);
   if(!current()||Date.now()>=expiry){URL.revokeObjectURL(url);return}
   showSponsor(url,destination,sponsor.kind);renderedExpires=expiry;scheduleView(sponsor,request);
  }
  try{
   // The official creative is public and needs neither consent nor identity.
   const identity=await Promise.race([localAds("ads.identity").catch(()=>null),new Promise(resolve=>setTimeout(()=>resolve(null),2000))]);
   if(!current())return;
   let sponsor=house,expiry=Date.now()+60000;
   if(identity?.installationId){
    try{
     const assigned=await ads("assign",{installationId:identity.installationId,locale});
     const until=Date.parse(assigned.expiresAt);
     if(assigned.sponsor?.imageUrl&&Number.isFinite(until)&&until>Date.now()){sponsor=assigned.sponsor;expiry=until}
    }catch{}
   }
   if(!current())return;
   try{await render(sponsor,expiry)}
   catch(error){if(sponsor===house)throw error;if(current())await render(house,Date.now()+60000)}
  }catch{if(current()&&renderedExpires<=Date.now())hideContent()}
  finally{if(current())timer=setTimeout(load,renderedExpires>Date.now()?Math.min(60000,renderedExpires-Date.now()+1000):60000)}
 }
 document.addEventListener("visibilitychange",()=>{if(!visible())visibleEvents.clear();void load()});
 const usageTimer=setInterval(()=>{if(visible())void refreshStats()},10000);
 window.addEventListener("pagehide",()=>{clearInterval(usageTimer);stopRefresh();hideContent()});
 void localeReady.then(load);
}
