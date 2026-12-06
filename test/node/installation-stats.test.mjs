import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {InstallationStats,STATS_INTERVAL_MS,startStatsReporting} from '../../runtime/installation-stats.mjs';
test('default-on, persisted counters and id, per-app payload, 15 minute interval, offline retry',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-stats-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'stats.sqlite3');
 let now=1000000,fail=false;
 const requests=[];
 const opts={now:()=>now,fetcher:async(url,opt)=>{assert.match(url,/\/api\/v3\/apps\/webhelm\/stats$/);assert.equal(opt.credentials,'omit');requests.push(JSON.parse(opt.body));if(fail)throw Error('offline');return Response.json({totalUsers:2,totalCalls:10})}};
 let store=new InstallationStats(file,opts);
 const action={source:'Official',name:'inspect'};
 assert.equal(store.status().enabled,true);assert.equal(store.status().adsEnabled,true);
 assert.equal(store.record(action,'chatgpt'),true);
 assert.equal(store.record({...action,name:'heartbeat'},'chatgpt'),false);
 assert.equal(store.record({...action,name:'Heartbeat',source:'Public'},'youtube'),false);
 assert.equal(store.record({...action,source:'Local'},'private'),true);
 assert.equal(store.record({...action,source:'Override'},'private'),true);
 assert.equal(store.record({...action,source:'Public'},'youtube'),true);
 assert.equal((await store.tick()).status,'synced');
 assert.deepEqual(requests[0].calls,{'chatgpt.inspect':1,'local.calls':2,'youtube.inspect':1});
 assert.deepEqual(Object.keys(requests[0]).sort(),['adViews','calls','installationId']);
 assert.match(requests[0].installationId,/^[a-f0-9-]{36}$/);
 now+=STATS_INTERVAL_MS-1;await store.tick();assert.equal(requests.length,1);
 now++;store.record(action,'chatgpt');fail=true;await assert.rejects(store.tick(),/offline/);
 assert.equal(requests[1].calls['chatgpt.inspect'],2);
 store.close();store=new InstallationStats(file,opts);
 fail=false;assert.equal((await store.tick()).status,'synced');assert.deepEqual(requests[2],requests[1]);
 store.setAdsEnabled(false);assert.equal(store.record(action,'chatgpt'),true);now+=STATS_INTERVAL_MS;await store.tick();assert.equal(requests.length,4);assert.equal(requests.at(-1).calls['chatgpt.inspect'],3);assert.ok(!Object.hasOwn(requests.at(-1),'adViews'));
 store.close();
});

test('Action counters and anonymous ad receipts share one persistent 15-minute upload',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-ad-stats-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'stats.sqlite3'),reports=[];let now=1000000,offline=false;
 const opts={now:()=>now,fetcher:async(url,opt)=>{
  assert.match(url,/\/api\/v3\/apps\/webhelm\/stats$/);reports.push(JSON.parse(opt.body));
  if(offline)throw Error('offline');return Response.json({totalUsers:1,totalCalls:1});
 }};
 let s=new InstallationStats(file,opts);
 const event={token:randomUUID(),eventId:randomUUID()};
 assert.ok(s.adIdentity());assert.equal(s.status().enabled,true);assert.equal(s.status().adsEnabled,true);
 const id=s.adIdentity();assert.equal(id,s.snapshot().installationId);
 s.record({source:'Official',name:'inspect'},'chatgpt');s.recordAdViews([event,event]);
 assert.equal((await s.tick()).status,'synced');
 assert.deepEqual(reports,[{installationId:id,calls:{'chatgpt.inspect':1},adViews:[event]}]);
 const another={token:event.token,eventId:randomUUID()};s.recordAdViews([another]);
 now+=STATS_INTERVAL_MS-1;assert.equal((await s.tick()).status,'skipped');
 now++;offline=true;await assert.rejects(s.tick(),/offline/);s.close();
 s=new InstallationStats(file,opts);assert.equal(s.adIdentity(),id);
 offline=false;await s.tick();assert.deepEqual(reports[2],reports[1]);
 s.setAdsEnabled(false);await s.tick();assert.deepEqual(reports.at(-1),{installationId:id,calls:{'chatgpt.inspect':1}});
 s.setAdsEnabled(false);assert.equal(s.adIdentity(),null);assert.deepEqual(s.recordAdViews([event]),[]);
 now+=STATS_INTERVAL_MS;assert.equal((await s.tick()).status,'synced');s.close();
});

test('legacy Action reporting migrates to automatic; isolated browser tests cannot upload',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-stats-migration-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'stats.sqlite3');
 const {DatabaseSync}=await import('node:sqlite');const db=new DatabaseSync(file);
 db.exec("CREATE TABLE installation(id TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 0,last_sync INTEGER NOT NULL DEFAULT 0); CREATE TABLE ad_consent(enabled INTEGER NOT NULL DEFAULT 0); INSERT INTO ad_consent VALUES(0);");
 db.prepare('INSERT INTO installation(id) VALUES(?)').run(randomUUID());db.close();
 let uploads=0;const opts={fetcher:async()=>{uploads++;return Response.json({totalCalls:0,totalUsers:1})}};
 let s=new InstallationStats(file,opts);assert.equal(s.status().enabled,true);assert.equal(s.adIdentity(),null);assert.equal((await s.tick()).status,'synced');assert.equal(uploads,1);s.close();
 s=new InstallationStats(path.join(root,'isolated.sqlite3'),{...opts,disabled:true});
 assert.equal(s.status().enabled,false);assert.equal(s.adIdentity(),null);assert.equal((await s.tick()).status,'skipped');assert.equal(uploads,1);s.close();
});

test('local day counts persist, reset on calendar rollover, and exclude historical heartbeat rows',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-stats-day-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 let now=new Date(2026,10,1,23,59,0).getTime();
 const file=path.join(root,'stats.sqlite3'),opts={now:()=>now};
 let s=new InstallationStats(file,opts);
 s.db.prepare('INSERT INTO counters(action,calls) VALUES(?,?)').run('chatgpt.heartbeat',99);
 s.db.prepare('INSERT INTO counters(action,calls) VALUES(?,?)').run('chatgpt.inspect',12);
 assert.deepEqual(s.localUsage(),{todayCalls:0,totalCalls:12});
 assert.equal(s.record({name:'heartbeat',source:'Official'},'chatgpt'),false);
 assert.equal(s.record({name:'inspect',source:'Official'},'chatgpt'),true);
 assert.deepEqual(s.localUsage(),{todayCalls:1,totalCalls:13});
 assert.deepEqual(s.snapshot().calls,{'chatgpt.inspect':13});
 s.close();s=new InstallationStats(file,opts);
 assert.deepEqual(s.localUsage(),{todayCalls:1,totalCalls:13});
 now=new Date(2026,10,2,0,1,0).getTime();
 assert.deepEqual(s.localUsage(),{todayCalls:0,totalCalls:13});
 s.close();s=new InstallationStats(file,{...opts,disabled:true});assert.deepEqual(s.localUsage(),{todayCalls:0,totalCalls:13});s.close();
});

test('automatic statistics scheduler uploads with ads disabled and retries independently of browser',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-auto-stats-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const reports=[];let fail=true,now=1000000;
 const store=new InstallationStats(path.join(root,'stats.sqlite3'),{now:()=>now,fetcher:async(url,opt)=>{
  reports.push(JSON.parse(opt.body));
  if(fail)throw Error('offline');
  return Response.json({totalUsers:1,totalCalls:1});
 }});
 store.setAdsEnabled(false);
 const reporter=startStatsReporting(()=>store,{intervalMs:10});
 try{
  await reporter.kick();
  assert.equal(reports.length,1);assert.equal(store.status().lastSync,null);
  assert.deepEqual(reports[0].calls,{});assert.ok(!Object.hasOwn(reports[0],'adViews'));
  fail=false;
  store.record({source:'Official',name:'inspect'},'chatgpt');
  const deadline=Date.now()+2000;
  while(store.status().lastSync===null&&Date.now()<deadline)await new Promise(r=>setTimeout(r,10));
  assert.equal(store.status().lastSync,now);
  assert.deepEqual(reports.at(-1).calls,{'chatgpt.inspect':1});
  const n=reports.length;
  now+=STATS_INTERVAL_MS;
  await reporter.kick();assert.equal(reports.length,n+1);assert.equal(reports.at(-1).calls['chatgpt.inspect'],1);
 }finally{await reporter.stop();store.close()}
});

test('all Action sources are counted without exposing private or nonconforming names; first use is due',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-all-actions-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const reports=[];const store=new InstallationStats(path.join(root,'stats.sqlite3'),{now:()=>1000000,fetcher:async(_,opt)=>{
  reports.push(JSON.parse(opt.body));return Response.json({totalUsers:1,totalCalls:4});
 }});
 try{
  store.setAdsEnabled(false);
  await store.tick();assert.equal(store.status().lastSync,1000000);
  for(const [source,name,platform] of [['Local','private_task','private'],['Override','inspect','private'],['Official','get_thread_state','chatgpt'],['Public','inspect','youtube']])
   assert.equal(store.record({source,name},platform),true);
  for(const source of ['Local','Override','Official','Public'])assert.equal(store.record({source,name:'Heartbeat'},'private'),false);
  assert.deepEqual(store.localUsage(),{todayCalls:4,totalCalls:4});
  assert.deepEqual(store.snapshot().calls,{'local.calls':3,'youtube.inspect':1});
  assert.equal(store.status().lastSync,null);
  await store.tick();
  assert.equal(reports.length,2);
  assert.deepEqual(reports[1].calls,{'local.calls':3,'youtube.inspect':1});
  assert.ok(!JSON.stringify(reports[1]).includes('private'));
 }finally{store.close()}
});

test('local Profile counts remain separate; upload aggregates with one installation ID',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-profile-stats-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'stats.sqlite3'),reports=[],now=()=>new Date(2026,11,6,12).getTime();
 const a=new InstallationStats(file,{profile:'default',now,fetcher:async(_,opt)=>{reports.push(JSON.parse(opt.body));return Response.json({totalUsers:1,totalCalls:4})}});
 a.record({name:'inspect',source:'Official'},'chatgpt');
 const b=new InstallationStats(file,{profile:'work',now});
 try{
  b.record({name:'inspect',source:'Official'},'chatgpt');
  b.record({name:'private',source:'Local'},'personal');
  a.record({name:'inspect',source:'Official'},'chatgpt');
  assert.deepEqual(a.localUsage(),{todayCalls:2,totalCalls:2});
  assert.deepEqual(b.localUsage(),{todayCalls:2,totalCalls:2});
  assert.equal(a.snapshot().installationId,b.snapshot().installationId);
  await a.tick();
  assert.deepEqual(reports[0].calls,{'chatgpt.inspect':3,'local.calls':1});
  assert.ok(!JSON.stringify(reports[0]).includes('work'));
 }finally{a.close();b.close()}
});
