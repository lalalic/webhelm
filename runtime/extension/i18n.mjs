// HTTP Idle pages cannot call chrome.i18n; load the same bundled catalog.
import {validIdleOrigin} from "./idle-bridge.mjs";
let idleMessages=null;
let idleLoading=null;
export async function initializeIdleLocale(){
 if(!validIdleOrigin(globalThis.location?.origin))return;
 if(!idleLoading)idleLoading=(async()=>{
  const locale=globalThis.navigator?.language?.toLowerCase().startsWith("zh")?"zh_CN":"en";
  try{
   const r=await fetch("/_locales/"+locale+"/messages.json",{cache:"no-store"});
   if(r.ok)idleMessages=await r.json();
  }catch{} // English literals remain available while Runtime restarts.
 })();
 await idleLoading;
}
// Chrome resolves the user's UI locale and falls back to the English catalog.
// English literals are also safe fallbacks for isolated Node tests.
export function t(key, fallback, ...args) {
  const values = args.map(value => String(value ?? ""));
  const translated = globalThis.chrome?.i18n?.getMessage(key, values)
    || idleMessages?.[key]?.message?.replace(/\$(\d+)/g, (_,n)=>values[Number(n)-1]??"");
  return translated || fallback.replace(/\$(\d+)/g, (_, n) => values[Number(n)-1] ?? "");
}

export function localizePage(doc = globalThis.document) {
  if (!doc?.querySelectorAll) return;
  doc.documentElement.lang = t("ui_language","en");
  for (const element of doc.querySelectorAll("[data-i18n]")) {
    element.textContent = t(element.dataset.i18n, element.textContent);
  }
  for (const attr of ["aria-label", "title", "placeholder", "alt"]) {
    for (const element of doc.querySelectorAll("[data-i18n-"+attr+"]")) {
      element.setAttribute(attr, t(element.getAttribute("data-i18n-"+attr), element.getAttribute(attr)));
    }
  }
}

// Keep RPC error strings stable for automation; translate only at the UI boundary.
const errorKeys = new Map([
  ["WebHelm daemon is not responding", "error_daemon"],
  ["WebHelm daemon is offline", "error_daemon_offline"],
  ["Another WebHelm operation is already running", "error_busy"],
  ["Session is no longer active", "error_session_active"],
  ["Session tab is no longer active", "error_session_tab_active"],
  ["Session tab is no longer leased", "error_session_leased"],
  ["Queue entry no longer available", "error_queue"],
  ["Keep Alive can be enabled only from a WebHelm Session", "error_keep_session"],
  ["Active HTTPS tab changed; reopen the Keep Alive menu", "error_tab_changed"],
  ["Keep Alive site is no longer registered", "error_site_missing"],
  ["Keep Alive requires a normal HTTPS website", "error_https"],
  ["No active sessions in this workspace", "error_no_sessions"],
  ["No active sessions to stop", "error_no_active"],
  ["Design Mode unavailable", "error_design_unavailable"],
  ["Design Mode requires Chrome 155+ Split View APIs", "error_design_chrome"],
  ["Activate a ChatGPT conversation tab before enabling Design Mode", "error_design_activate"],
  ["Design Mode restore is pending; cannot enable", "error_design_restore"],
  ["Session tab not found", "error_design_tab"],
  ["Agent Session has no managed Chrome tab group", "error_design_group"],
  ["Agent tab is already in a Split View", "error_design_split"],
  ["Pinned Session tabs are not supported", "error_design_pinned"],
  ["Active ChatGPT tab is already owned, split or pinned", "error_design_chat_owned"],
  ["Chrome could not place ChatGPT adjacent to the Session tab", "error_design_adjacent"],
  ["Invalid advertising start date", "error_ad_start"],
  ["Invalid HTTPS URL", "error_image_url"],
  ["Select a PNG, JPEG or WebP image up to 5 MB", "error_upload_file"],
  ["Invalid advertisement image", "error_ad_image"],
  ["Advertisement image too large", "error_ad_large"],
  ["Empty advertisement image", "error_ad_empty"],
  ["Service unavailable", "error_service"],
  ["Active tab changed; reopen the WebHelm menu", "error_design_tab_changed"],
  ["This tab already belongs to WebHelm; switch to one of your own tabs", "error_design_own_tab"],
  ["Unpin this tab before entering Design Mode", "error_design_unpin"],
  ["Choose ChatGPT, Claude or Gemini", "error_design_choose"],
  ["Open a web page before entering Design Mode", "error_design_page"],
  ["The chat tab closed or changed; reopen the WebHelm menu", "error_design_chat_changed"],
]);
export function localizeError(message) {
  const text = String(message ?? "");
  const key = errorKeys.get(text);
  return key ? t(key, text) : text;
}
