import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {CONFIG_ROOT} from './config-paths.mjs';

export const STATS_INTERVAL_MS=15*60*1000;
const BASE='https://webhelm-commerce-v2-staging.lalalic-48f.workers.dev/api/v3/apps/webhelm/stats';
const KEY=/^[a-z0-9][a-z0-9-]{0,63}\.[a-z0-9][a-z0-9-]{0,79}$/;
const MAX_KEYS=512,MAX_CALLS=1_000_000_000;
export class InstallationStats {
 constructor(file=path.join(CONFIG_ROOT,'installation-stats.sqlite3'),{fetcher=fetch,now=Date.now}={}){
  this.fetcher=fetcher;this.now=now;this.running=false;this.controller=null;
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  if(fs.existsSync(file)&&!fs.lstatSync(file).isFile())throw Error('Invalid installation stats database');
  this.db=new DatabaseSync(file);fs.chmodSync(file,0o600);
  this.db.exec(`PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL;
   CREATE TABLE IF NOT EXISTS installation(id TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 0,last_sync INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE IF NOT EXISTS counters(action TEXT PRIMARY KEY,calls INTEGER NOT NULL CHECK(calls>=0));`);
  this.db.exec('BEGIN IMMEDIATE');
  try{if(!this.db.prepare('SELECT id FROM installation').get())this.db.prepare('INSERT INTO installation(id) VALUES(?)').run(randomUUID());this.db.exec('COMMIT')}
  catch(e){this.db.exec('ROLLBACK');throw e}
 }
 status(){const row=this.db.prepare('SELECT enabled,last_sync FROM installation').get();return {enabled:row.enabled===1,lastSync:row.last_sync||null}}
 setEnabled(enabled){if(typeof enabled!=='boolean')throw Error('Expected boolean statistics consent');this.db.prepare('UPDATE installation SET enabled=?,last_sync=CASE WHEN enabled<>? THEN 0 ELSE last_sync END').run(Number(enabled),Number(enabled));if(!enabled)this.controller?.abort();return this.status()}
 record(resolved,platform){
  // Never report private/local action names, configuration, account IDs or
  // payment information. Count an attempted invocation, not a credit charge.
  if(!['Official','Public'].includes(resolved?.source)||resolved.name?.toLowerCase()==='heartbeat'||!this.status().enabled)return false;
  const key=platform+'.'+resolved.name;if(!KEY.test(key))return false;
  const prior=this.db.prepare('SELECT calls FROM counters WHERE action=?').get(key);
  if(!prior&&this.db.prepare('SELECT COUNT(*) AS n FROM counters').get().n>=MAX_KEYS)return false;
  if((prior?.calls||0)>=MAX_CALLS)return false;
  this.db.prepare('INSERT INTO counters(action,calls) VALUES(?,1) ON CONFLICT(action) DO UPDATE SET calls=calls+1').run(key);
  return true;
 }
 snapshot(){return {installationId:this.db.prepare('SELECT id FROM installation').get().id,calls:Object.fromEntries(this.db.prepare('SELECT action,calls FROM counters ORDER BY action').all().map(r=>[r.action,r.calls]))}}
 async tick(){
  const state=this.status();if(!state.enabled||this.running||state.lastSync!==null&&this.now()-state.lastSync<STATS_INTERVAL_MS)return {status:'skipped'};
  this.running=true;this.controller=new AbortController();
  try{
   const payload=this.snapshot();
   const response=await this.fetcher(BASE,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload),redirect:'error',credentials:'omit',signal:AbortSignal.any([this.controller.signal,AbortSignal.timeout(10000)])});
   if(!response.ok)throw Error('Statistics service unavailable');
   const totals=await response.json();
   if(!Number.isSafeInteger(totals.totalCalls)||totals.totalCalls<0||!Number.isSafeInteger(totals.totalUsers)||totals.totalUsers<0)throw Error('Invalid statistics response');
   if(this.status().enabled)this.db.prepare('UPDATE installation SET last_sync=? WHERE enabled=1').run(this.now());
   return {status:'synced',...totals};
  }finally{this.running=false;this.controller=null}
 }
 close(){this.db.close()}
}
let store;
export function installationStats(){return store??=new InstallationStats()}
