import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {SHARED_CONFIG_ROOT,PROFILE_NAME} from './config-paths.mjs';

export const STATS_INTERVAL_MS=15*60*1000;
const BASE='https://webhelm-commerce-production.lalalic-48f.workers.dev/api/v3/apps/webhelm/stats';
const KEY=/^[a-z0-9][a-z0-9-]{0,63}\.[a-z0-9][a-z0-9-]{0,79}$/;
const MAX_KEYS=512,MAX_CALLS=1_000_000_000;
const OTHER_CALLS="local.calls";
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
// Device calendar day, including DST.
function localDay(ms){const d=new Date(ms);return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-')}
const COUNTABLE="lower(substr(action,instr(action,'.')+1)) <> 'heartbeat'";
export class InstallationStats {
 constructor(file=path.join(SHARED_CONFIG_ROOT,'installation-stats.sqlite3'),{fetcher=fetch,now=Date.now,disabled=false,profile=PROFILE_NAME}={}){
  this.profile=profile;this.fetcher=fetcher;this.now=now;this.disabled=disabled;this.running=false;this.controller=null;
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  if(fs.existsSync(file)&&!fs.lstatSync(file).isFile())throw Error('Invalid installation stats database');
  this.db=new DatabaseSync(file);fs.chmodSync(file,0o600);
  this.db.exec(`PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL;
   CREATE TABLE IF NOT EXISTS installation(id TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 1,last_sync INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE IF NOT EXISTS counters(action TEXT PRIMARY KEY,calls INTEGER NOT NULL CHECK(calls>=0));
   CREATE TABLE IF NOT EXISTS daily_calls(day TEXT PRIMARY KEY,calls INTEGER NOT NULL CHECK(calls>=0));
   CREATE TABLE IF NOT EXISTS profile_daily_calls(profile TEXT NOT NULL,day TEXT NOT NULL,calls INTEGER NOT NULL CHECK(calls>=0),PRIMARY KEY(profile,day));
   CREATE TABLE IF NOT EXISTS ad_consent(enabled INTEGER NOT NULL DEFAULT 1);
   CREATE TABLE IF NOT EXISTS ad_views(event_id TEXT PRIMARY KEY,token TEXT NOT NULL,created_at INTEGER NOT NULL);
   INSERT INTO ad_consent(enabled) SELECT CASE WHEN EXISTS(SELECT 1 FROM installation) THEN 0 ELSE 1 END WHERE NOT EXISTS(SELECT 1 FROM ad_consent);`);
  this.db.exec('BEGIN IMMEDIATE');
  try{if(!this.db.prepare('SELECT id FROM installation').get())this.db.prepare('INSERT INTO installation(id,enabled) VALUES(?,1)').run(randomUUID());if(!disabled)this.db.exec("UPDATE installation SET enabled=1,last_sync=0 WHERE enabled<>1");this.db.exec('COMMIT')}
  catch(e){this.db.exec('ROLLBACK');throw e}
 }
 status(){const row=this.db.prepare('SELECT enabled,last_sync FROM installation').get();return {enabled:!this.disabled,adsEnabled:!this.disabled&&this.db.prepare("SELECT enabled FROM ad_consent").get().enabled===1,lastSync:row.last_sync||null}}
 setAdsEnabled(enabled){
  if(typeof enabled!=='boolean')throw Error('Expected boolean advertisement statistics consent');
  this.db.prepare('UPDATE ad_consent SET enabled=?').run(Number(enabled));
  if(!enabled){this.controller?.abort();this.db.exec('DELETE FROM ad_views')}
  this.db.exec('UPDATE installation SET last_sync=0');
  return this.status();
 }
 adIdentity(){return this.status().adsEnabled?this.snapshot().installationId:null}
 recordAdViews(events){
  if(!this.status().adsEnabled)return [];
  const accepted=[];
  for(const e of events.slice(0,500)){
   if(!e||!UUID.test(e.token)||!UUID.test(e.eventId))continue;
   if(this.db.prepare('SELECT COUNT(*) AS n FROM ad_views').get().n>=2000)break;
   this.db.prepare('INSERT OR IGNORE INTO ad_views(event_id,token,created_at) VALUES(?,?,?)').run(e.eventId,e.token,this.now());accepted.push(e.eventId);
  }
  return accepted;
 }
 record(resolved,platform){
  // Count every actual Action invocation, including local and overridden
  // Actions. Never send private names or names outside the public key format.
  if(typeof resolved?.name!=='string'||!resolved.name||resolved.name.toLowerCase()==='heartbeat'||!this.status().enabled)return false;
  const publicKey=platform+'.'+resolved.name;
  let key=['Official','Public'].includes(resolved.source)&&KEY.test(publicKey)?publicKey:OTHER_CALLS;
  this.db.exec('BEGIN IMMEDIATE');
  try{
   const keys=this.db.prepare('SELECT COUNT(*) AS n FROM counters WHERE '+COUNTABLE).get().n;
   const lookup=this.db.prepare('SELECT calls FROM counters WHERE action=?');
   let prior=lookup.get(key);
   // Reserve room for the anonymous aggregate rather than dropping local calls.
   if(key!==OTHER_CALLS&&((!prior&&keys>=MAX_KEYS-1)||(prior?.calls||0)>=MAX_CALLS)){
    key=OTHER_CALLS;prior=lookup.get(key);
   }
   if((!prior&&keys>=MAX_KEYS)||(prior?.calls||0)>=MAX_CALLS){
    this.db.exec('ROLLBACK');return false;
   }
   this.db.prepare('INSERT INTO counters(action,calls) VALUES(?,1) ON CONFLICT(action) DO UPDATE SET calls=calls+1').run(key);
   this.db.prepare('INSERT INTO daily_calls(day,calls) VALUES(?,1) ON CONFLICT(day) DO UPDATE SET calls=calls+1').run(localDay(this.now()));
   if(this.profile!=='default')this.db.prepare('INSERT INTO profile_daily_calls(profile,day,calls) VALUES(?,?,1) ON CONFLICT(profile,day) DO UPDATE SET calls=calls+1').run(this.profile,localDay(this.now()));
   if(keys===0)this.db.exec('UPDATE installation SET last_sync=0');
   this.db.exec('COMMIT');
  }catch(e){this.db.exec('ROLLBACK');throw e}
  return true;
 }
 localUsage(){
  const day=localDay(this.now());
  const local=this.db.prepare('SELECT COALESCE(SUM(CASE WHEN day=? THEN calls ELSE 0 END),0) AS todayCalls,COALESCE(SUM(calls),0) AS totalCalls FROM profile_daily_calls WHERE (?=\'default\' OR profile=?)').get(day,this.profile,this.profile);
  if(this.profile!=='default')return {...local};
  // Existing installation totals predate profiles and belong to default.
  // Subtract all explicitly attributed named-profile activity; uploads still
  // use the original aggregate counters and never contain profile names.
  const todayCalls=this.db.prepare('SELECT calls FROM daily_calls WHERE day=?').get(day)?.calls||0;
  const totalCalls=this.db.prepare('SELECT COALESCE(SUM(counters.calls),0) AS n FROM counters WHERE '+COUNTABLE).get().n;
  return {todayCalls:Math.max(0,todayCalls-local.todayCalls),totalCalls:Math.max(0,totalCalls-local.totalCalls)};
 }
 snapshot(){return {installationId:this.db.prepare('SELECT id FROM installation').get().id,calls:Object.fromEntries(this.db.prepare('SELECT action,calls FROM counters WHERE '+COUNTABLE+' ORDER BY action').all().map(r=>[r.action,r.calls]))}}
 async tick(){
  const state=this.status();if((!state.enabled&&!state.adsEnabled)||this.running||state.lastSync!==null&&this.now()-state.lastSync<STATS_INTERVAL_MS)return {status:'skipped'};
  this.running=true;this.controller=new AbortController();
  try{
   const {installationId,calls}=this.snapshot();
   this.db.prepare('DELETE FROM ad_views WHERE created_at<?').run(this.now()-172800000);
   const adViews=state.adsEnabled?this.db.prepare('SELECT token,event_id AS eventId FROM ad_views ORDER BY created_at LIMIT 40').all():[];
   const payload={installationId,...(state.enabled?{calls}:{}),...(state.adsEnabled?{adViews}:{})};
   const response=await this.fetcher(BASE,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload),redirect:'error',credentials:'omit',signal:AbortSignal.any([this.controller.signal,AbortSignal.timeout(10000)])});
   if(!response.ok)throw Error('Statistics service unavailable');
   const totals=await response.json();
   if(!Number.isSafeInteger(totals.totalCalls)||totals.totalCalls<0||!Number.isSafeInteger(totals.totalUsers)||totals.totalUsers<0)throw Error('Invalid statistics response');
   for(const view of adViews)this.db.prepare('DELETE FROM ad_views WHERE event_id=?').run(view.eventId);
   if(this.status().enabled||this.status().adsEnabled)this.db.prepare('UPDATE installation SET last_sync=?').run(this.now());
   return {status:'synced',...totals};
  }finally{this.running=false;this.controller=null}
 }
 close(){this.db.close()}
}
let store;
export function installationStats(){return store??=new InstallationStats(undefined,{disabled:process.env.WEBHELM_STATS_DISABLED==="1"||!!process.env.WEBHELM_CDP_URL})}

// Independent of Idle tabs, Chrome RPC, Keep Alive and ad delivery. Each
// successful upload is throttled by the persisted timestamp in tick().
export function startStatsReporting(getStore=installationStats,{intervalMs=60000,onError=()=>{}}={}){
 let stopped=false,pending=null,store;
 function kick(){
  if(stopped)return Promise.resolve();
  if(pending)return pending;
  pending=Promise.resolve().then(()=>{store=getStore();return store.tick();})
   .catch(error=>{onError(error);}).finally(()=>{pending=null});
  return pending;
 }
 const timer=setInterval(kick,intervalMs);timer.unref?.();
 void kick();
 return {kick,async stop(){stopped=true;clearInterval(timer);store?.controller?.abort();await pending;}};
}
