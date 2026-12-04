const params = new URLSearchParams(location.search);
const workspace = params.get("workspace") || "";
const role = params.get("role") || "";
// A lease carries the actual Chrome tabId for one-time CDP target discovery.
const tabId = params.get("tabId") || "";
const validTabId = /^\d+$/.test(tabId);

// Keep this exact lease title: WebHelm's tab identity protocol depends on it.
document.title = role === "lease" && validTabId
  ? `${location.pathname.endsWith("/workspace.html") ? "__BW_TAB_" : "__WEBHELM_TAB_"}${tabId}__`
  : role === "idle" && workspace
    ? "WebHelm · Idle"
    : "WebHelm";

const setText = (id, value) => {
  const element = document.getElementById(id);
  if (element) element.textContent = value;
};

setText("workspace-name", workspace || "Not assigned");

if (role === "idle" && workspace) {
  setText("status-label", "Idle · Awaiting next task");
  setText("description", "This tab is in the WebHelm pool and will be reused automatically when a task needs it.");
  setText("help-text", "No action required. Leave this tab open. This status describes the tab, not daemon connectivity.");
  const sponsorOptedOut = () => {
    try { return location.hash === "#sponsor-opt-out=1" || localStorage.getItem("webhelm.adsOptOut") === "1"; }
    catch { return true; }
  };
  const setting = document.getElementById("sponsor-setting");
  const control = document.getElementById("sponsor-opt-out");
  const card=document.getElementById("sponsor-card");
  const image=document.getElementById("sponsor-image");
  const link=document.getElementById("sponsor-link");
  if (setting && control && card && image && link) {
    let generation=0, timer, controller, imageObjectUrl;
    function hideSponsor(){
      generation++;
      controller?.abort();
      if(timer)clearTimeout(timer);
      card.hidden=true;
      image.removeAttribute?.("src");
      if(imageObjectUrl){URL.revokeObjectURL(imageObjectUrl);imageObjectUrl=undefined;}
      link.removeAttribute?.("href");
    }
    setting.hidden = false;
    control.checked = sponsorOptedOut();
    control.onchange = () => {
      try { localStorage.setItem("webhelm.adsOptOut", control.checked ? "1" : "0"); }
      catch { control.checked = true; }
      if (control.checked) hideSponsor();
      else loadSponsor().catch(() => {});
    };
    async function loadSponsor() {
      hideSponsor();
      if (sponsorOptedOut() || document.visibilityState !== "visible" || typeof fetch !== "function") return;
      const request=generation;
      controller=new AbortController();
      const activeController=controller;
      const timeout=setTimeout(()=>activeController.abort(),5000);
      try {
        const response = await fetch("https://webhelm.qili2.com/api/v1/sponsors/idle", { credentials: "omit", referrerPolicy:"no-referrer", cache:"no-store", signal:activeController.signal });
        if (response.status!==200) return;
        const { sponsor } = await response.json();
        if (request!==generation || sponsorOptedOut() || document.visibilityState !== "visible") return;
        const expires=Date.parse(sponsor?.endsAt);
        if (!Number.isFinite(expires) || expires<=Date.now()) return;
        const creative=new URL(sponsor.imageUrl),destination=new URL(sponsor.destinationUrl);
        if(creative.origin!=="https://webhelm.qili2.com"||creative.username||creative.password||creative.search||creative.hash||destination.protocol!=="https:"||destination.username||destination.password)return;
        const creativeResponse=await fetch(creative.href,{credentials:"omit",referrerPolicy:"no-referrer",cache:"no-store",redirect:"error",signal:activeController.signal});
        const contentType=(creativeResponse.headers.get("content-type")||"").split(";")[0];
        if(!creativeResponse.ok||!["image/svg+xml","image/png","image/jpeg","image/webp"].includes(contentType))return;
        const reader=creativeResponse.body?.getReader();
        if(!reader)return;
        const chunks=[];let length=0;
        try{
          while(true){const {done,value}=await reader.read();if(done)break;length+=value.length;if(length>1048576){await reader.cancel();return}chunks.push(value)}
        }finally{reader.releaseLock()}
        if(!length||request!==generation||sponsorOptedOut()||document.visibilityState!=="visible"||expires<=Date.now())return;
        imageObjectUrl=URL.createObjectURL(new Blob(chunks,{type:contentType}));
        setText("sponsor-title", sponsor.title);
        setText("sponsor-body", sponsor.body);
        image.referrerPolicy="no-referrer";
        image.src = imageObjectUrl;
        link.href = destination.href;
        card.hidden = false;
        timer=setTimeout(hideSponsor,Math.min(expires-Date.now(),2147483647));
      } finally {clearTimeout(timeout)}
    }
    document.addEventListener?.("visibilitychange",()=>loadSponsor().catch(()=>{}));
    globalThis.addEventListener?.("pagehide",hideSponsor);
    globalThis.addEventListener?.("storage",()=>{control.checked=sponsorOptedOut();loadSponsor().catch(()=>{})});
    loadSponsor().catch(() => {});
  }
} else if (role === "lease" && validTabId && workspace) {
  setText("status-label", "Reserved for a task");
  setText("description", "WebHelm has assigned this tab to a browser session.");
}
