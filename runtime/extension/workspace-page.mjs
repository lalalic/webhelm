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
  if (setting && control) {
  setting.hidden = false;
  control.checked = sponsorOptedOut();
  control.onchange = () => {
    try { localStorage.setItem("webhelm.adsOptOut", control.checked ? "1" : "0"); }
    catch { control.checked = true; }
    if (control.checked) document.getElementById("sponsor-card").hidden = true;
    else loadSponsor().catch(() => {});
  };
  async function loadSponsor() {
    if (sponsorOptedOut() || document.visibilityState === "hidden" || typeof fetch !== "function") return;
    const response = await fetch("https://webhelm.qili2.com/api/v1/sponsors/idle", { credentials: "omit", referrerPolicy:"no-referrer", signal:AbortSignal.timeout(5000) });
    if (!response.ok) return;
    const { sponsor } = await response.json();
    if (sponsorOptedOut() || document.visibilityState === "hidden") return;
    if (!sponsor?.imageUrl?.startsWith("https://webhelm.qili2.com/") || !sponsor.destinationUrl?.startsWith("https://")) return;
    if (sponsor.endsAt && Date.parse(sponsor.endsAt)<=Date.now()) return;
    setText("sponsor-title", sponsor.title);
    setText("sponsor-body", sponsor.body);
    document.getElementById("sponsor-image").src = sponsor.imageUrl;
    document.getElementById("sponsor-link").href = sponsor.destinationUrl;
    document.getElementById("sponsor-card").hidden = false;
  }
  document.addEventListener?.("visibilitychange",()=>{if(document.visibilityState==="hidden")document.getElementById("sponsor-card").hidden=true;else loadSponsor().catch(()=>{});});
  loadSponsor().catch(() => {});
  }
} else if (role === "lease" && validTabId && workspace) {
  setText("status-label", "Reserved for a task");
  setText("description", "WebHelm has assigned this tab to a browser session.");
}
