import {listPlatforms, platformHeartbeatManifest, actionPath} from './platforms.mjs';
import {documentTitle,siteOrigin} from './extension/site-registry.mjs';

// Metadata is read from the actual page before releasing its leased tab.
export function heartbeatPageTitle(page,siteId) {
  try { return siteOrigin(page?.url)===siteId ? documentTitle(page.title,page.url) : ''; }
  catch { return ''; }
}

const MAX_INTERVAL_MINUTES = 24 * 60;
const MIN_INTERVAL_MINUTES = 5;
const RETRY_INTERVAL_MS = 5 * 60000;

function matchingOrigin(pattern, origin) {
  try { return new URL(String(pattern).replaceAll('*','webhelm-wildcard')).origin === origin; }
  catch { return false; }
}

// A platform opts in through a manifest keep_alive declaration. There is NO
// generic web request or URL ping: only its own read-only Action can decide
// whether a login is alive, expired, or unknown.
export function resolveSiteHeartbeat(site, names=listPlatforms, manifestFor=platformHeartbeatManifest, actionFor=actionPath) {
  let origin;
  try {
    const url = new URL(site?.url);
    if (!site?.enabled || url.protocol !== 'https:' || url.origin !== site.id ||
        url.username || url.password || url.search || url.hash) return null;
    origin = url.origin;
  } catch { return null; }
  for (const platform of names()) {
    const manifest = manifestFor(platform);
    const conf = manifest.keep_alive;
    if (!conf || conf.enabled === false || !Array.isArray(manifest.url_patterns) ||
        !manifest.url_patterns.some(pattern => matchingOrigin(pattern,origin))) continue;
    const action = conf.action || 'heartbeat';
    actionFor(platform,action); // Ensure only declared local Actions execute.
    const minutes = Number(conf.interval_minutes ?? 30);
    if (!Number.isFinite(minutes) || minutes < MIN_INTERVAL_MINUTES || minutes > MAX_INTERVAL_MINUTES)
      throw Error(`Invalid keep_alive interval for ${platform}`);
    const target = new URL(conf.url || site.url);
    if (target.protocol !== 'https:' || target.origin !== origin || target.username || target.password ||
        target.search || target.hash) throw Error(`Invalid keep_alive URL for ${platform}`);
    return {platform,action,url:target.href,intervalMs:minutes*60000};
  }
  return null;
}

// Transient page/Action failures must not permanently freeze monitoring.
// Only positive login evidence is ever displayed as alive.
export function createSiteKeepaliveScheduler({listSites, report, run, resolve=resolveSiteHeartbeat,
  now=Date.now, canRun=async()=>true, recover=async()=>true}) {
  const next = new Map();
  const cleanup = new Map();
  let active = false;
  return {
    async tick({siteIds=null}={}) {
      if (active) return {busy:true};
      active=true;
      try {
        // Retry only the old Session's release, never the failed Action.
        for (const [id, pending] of cleanup) {
          if (now() < pending.at) continue;
          pending.at=now()+60000;
          try { if (await recover(pending.sessionId)) cleanup.delete(id); } catch {}
        }
        const sites=await listSites();
        const known=new Set(sites.map(s=>s.id));
        for (const id of next.keys()) if (!known.has(id)) next.delete(id);
        for (const site of sites) {
          if (siteIds!==null && !siteIds.includes(site.id)) continue;
          if (cleanup.has(site.id)) continue;
          const previous=next.get(site.id);
          const current=previous?.revision === site.revision ? previous : null;
          if (current?.paused || (current && now() < current.at)) continue;
          let plan;
          try {plan = resolve(site);} catch {plan=null; }
          if (!plan) {
            next.set(site.id,{at:Infinity,revision:site.revision,paused:true});
            await report({id:site.id,revision:site.revision,status:'unsupported'});
            continue;
          }
          if (!await canRun()) return {deferred:true};
          next.set(site.id,{at:now()+plan.intervalMs,revision:site.revision});
          let reason='error', releaseSessionId, title;
          try {
            const result=await run({...plan,site});
            releaseSessionId=result?.releaseSessionId;
            title=documentTitle(result?.title);
            reason=['alive','login_required','unknown','release_error'].includes(result?.status)?result.status:'unknown';
          } catch { /* No secret URLs, cookies, or Action traces in the popup. */ }
          const status=['alive','login_required','unknown','release_error'].includes(reason)?reason:'error';
          // Retry inconclusive checks soon; actual logout evidence is rechecked
          // on the normal interval. A failed release fences further checks.
          const intervalMs=['unknown','error'].includes(status)
            ?Math.min(plan.intervalMs,RETRY_INTERVAL_MS):plan.intervalMs;
          if (reason==='release_error' && releaseSessionId)
            cleanup.set(site.id,{sessionId:releaseSessionId,at:now()+60000});
          next.set(site.id,{at:now()+intervalMs,revision:site.revision});
          await report({id:site.id,revision:site.revision,platform:plan.platform,status,reason,paused:false,
            ...(status==='alive'&&title?{title}:{})});
          return {id:site.id,status};
        }
        return {idle:true};
      } finally {active=false;}
    },
  };
}
