import {t, localizePage, initializeIdleLocale} from "./i18n.mjs";
localizePage();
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

setText("workspace-name", workspace || t("unassigned","Not assigned"));

if (role === "idle" && workspace) {
  setText("status-label", t("idle_wait","Idle · Awaiting next task"));
  setText("description", t("idle_desc","This tab is in the WebHelm pool and will be reused automatically when a task needs it."));
  setText("help-text", t("idle_help","No action required. Leave this tab open. This status describes the tab, not daemon connectivity."));
} else if (role === "lease" && validTabId && workspace) {
  setText("status-label", t("reserved_task","Reserved for a task"));
  setText("description", t("reserved_desc","WebHelm has assigned this tab to a browser session."));
}

// Refresh the localized UI when an HTTP Idle page finishes loading its
// catalog. Keep initial rendering synchronous for fast lease identity.
void initializeIdleLocale().then(()=>{
 localizePage();
 if(role==="idle"&&workspace){
  setText("status-label",t("idle_wait","Idle · Awaiting next task"));
  setText("description",t("idle_desc","This tab is in the WebHelm pool and will be reused automatically when a task needs it."));
  setText("help-text",t("idle_help","No action required. Leave this tab open. This status describes the tab, not daemon connectivity."));
 }else if(role==="lease"&&validTabId&&workspace){
  setText("status-label",t("reserved_task","Reserved for a task"));
  setText("description",t("reserved_desc","WebHelm has assigned this tab to a browser session."));
 }
});
