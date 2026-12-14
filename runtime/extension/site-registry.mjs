// Site keep-alive configuration lives in the managed Chrome profile, not a
// leased WebHelm Session. No cookies, credentials, or page contents are stored.
export const SITE_STORAGE_KEY = 'webhelm.keepalive.sites.v1';
export const SITE_STATUS_KEY = 'webhelm.keepalive.status.v1';

export function siteOrigin(rawUrl) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password)
    throw Error('Keep Alive requires a normal HTTPS website');
  return parsed.origin;
}

// Keep one registration per origin, but retain the exact page path for opening
// and for display. Never persist query parameters or fragments.
export function sitePage(rawUrl) {
  const parsed = new URL(rawUrl);
  const origin = siteOrigin(rawUrl);
  return parsed.pathname === '/' ? origin : origin + parsed.pathname;
}

export async function listKeptSites(chromeApi) {
  const record = (await chromeApi.storage.local.get(SITE_STORAGE_KEY))[SITE_STORAGE_KEY];
  return Array.isArray(record) ? record.filter(site => {
    if (!site || typeof site.id !== 'string' || typeof site.url !== 'string' || site.enabled !== true) return false;
    try { return site.id === siteOrigin(site.url) && site.url === sitePage(site.url); }
    catch { return false; }
  }) : [];
}

export function documentTitle(title, rawUrl) {
  // Chrome may report a URL or bare hostname on loading/error pages.
  if(typeof title!=='string') return '';
  const name=title.trim();
  if(!name || /^https?:\/\//i.test(name)) return '';
  if(rawUrl) try {
    const url=new URL(rawUrl);
    if(name===url.hostname || name===url.host || name===url.host+url.pathname) return '';
  } catch {}
  return name.slice(0,300);
}

export function siteIsOffline(site) {
  return site?.status==='login_required' ||
    (site?.status==='failed' && site?.reason==='login_required');
}

// Legacy daemons stored every inconclusive heartbeat as "failed". Preserve
// its specific evidence rather than labeling a timeout as a logged-out site.
export function siteCheckStatus(state) {
  const status=state?.status;
  if (status==='failed')
    return ['login_required','unknown','error','release_error'].includes(state.reason)
      ?state.reason:'error';
  return ['alive','login_required','unknown','error','release_error','unsupported','pending'].includes(status)
    ?status:'pending';
}

export async function activeKeepAliveTab(chromeApi) {
  const [tab] = await chromeApi.tabs.query({active:true,lastFocusedWindow:true});
  try {
    return {id:tab.id, origin:siteOrigin(tab.url), url:sitePage(tab.url), title:documentTitle(tab.title,tab.url)};
  } catch { return null; }
}

// Serialize registry writes so title refreshes cannot resurrect removed sites
// or overwrite another registration's revision.
let registryWrites = Promise.resolve();
function writeRegistry(task) {
  const result=registryWrites.then(task);
  registryWrites=result.catch(()=>{});
  return result;
}

export function setKeptSite(chromeApi, url, enabled, title = '') {
  return writeRegistry(()=>setKeptSiteInternal(chromeApi,url,enabled,title));
}

async function setKeptSiteInternal(chromeApi, url, enabled, title) {
  const id = siteOrigin(url);
  const current = await listKeptSites(chromeApi);
  const page = sitePage(url);
  const prior = current.find(site => site.id === id && site.url === page);
  const sites = current.filter(site => site.id !== id);
  const name = documentTitle(title,url) || documentTitle(prior?.title,url);
  if (enabled) sites.push({id, url:page, ...(name ? {title:name} : {}), enabled:true, addedAt:Date.now(), revision:crypto.randomUUID()});
  sites.sort((a,b) => a.id.localeCompare(b.id));
  await chromeApi.storage.local.set({[SITE_STORAGE_KEY]: sites});
  if (!enabled) {
    for (const storage of [chromeApi.storage.local,chromeApi.storage.session]) {
      const states = (await storage.get(SITE_STATUS_KEY))[SITE_STATUS_KEY] || {};
      delete states[id];
      await storage.set({[SITE_STATUS_KEY]: states});
    }
  }
  return {id, enabled:Boolean(enabled), sites};
}

// Remember titles from already-open matching pages, including registrations
// created before title persistence existed. Never navigate just for a title.
export function rememberKeptSiteTitles(chromeApi,tabs) {
  const titles=new Map();
  for(const tab of tabs || []) {
    try {
      const title=documentTitle(tab.title,tab.url);
      if(title) titles.set(sitePage(tab.url),title);
    } catch {}
  }
  if(!titles.size) return Promise.resolve();
  return writeRegistry(async()=>{
    const sites=await listKeptSites(chromeApi);
    let changed=false;
    const next=sites.map(site=>{
      const title=titles.get(site.url);
      if(!title || title===site.title) return site;
      changed=true;
      return {...site,title};
    });
    if(changed) await chromeApi.storage.local.set({[SITE_STORAGE_KEY]:next});
  });
}

export async function sitesWithStatus(chromeApi) {
  const [sites, stored, legacy] = await Promise.all([listKeptSites(chromeApi),
    chromeApi.storage.local.get(SITE_STATUS_KEY),chromeApi.storage.session.get(SITE_STATUS_KEY)]);
  return sites.map(site => {
    const durable=stored[SITE_STATUS_KEY]?.[site.id];
    const old=legacy[SITE_STATUS_KEY]?.[site.id];
    const state=durable?.revision===site.revision ? durable :
      (!durable && old && (!old.checkedAt || old.checkedAt>=site.addedAt) ? old : {});
    const status=siteCheckStatus(state);
    return {...site,status,
      paused:status==='unsupported',
      ...(['login_required','unknown','error','release_error'].includes(status)?{reason:status}:{}),
      ...(state.checkedAt ? {checkedAt:state.checkedAt} : {}),
      ...(state.platform ? {platform:state.platform} : {})};
  });
}

export function reportKeptSite(chromeApi, report) {
  return writeRegistry(()=>reportKeptSiteInternal(chromeApi,report));
}

async function reportKeptSiteInternal(chromeApi, report) {
  const sites=await listKeptSites(chromeApi);
  const registered = sites.find(site => site.id === report?.id && site.revision === report?.revision);
  if (!registered || !['alive','login_required','unknown','error','unsupported','release_error','failed'].includes(report?.status))
    return {ignored:true};
  const states = (await chromeApi.storage.local.get(SITE_STATUS_KEY))[SITE_STATUS_KEY] || {};
  states[report.id] = {revision:report.revision,status:report.status,checkedAt:Date.now(),
    paused:report.paused===true,
    ...(['login_required','unknown','error','release_error'].includes(report.reason)?{reason:report.reason}:{}),
    ...(typeof report.platform === 'string' ? {platform:report.platform} : {})};
  const title=report.status==='alive' ? documentTitle(report.title,registered.url) : '';
  const updates={[SITE_STATUS_KEY]:states};
  if(title && title!==registered.title)
    updates[SITE_STORAGE_KEY]=sites.map(site=>site===registered?{...site,title}:site);
  await chromeApi.storage.local.set(updates);
  return {ok:true};
}
