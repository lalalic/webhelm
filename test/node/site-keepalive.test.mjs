import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveSiteHeartbeat,createSiteKeepaliveScheduler,heartbeatPageTitle} from '../../runtime/site-keepalive.mjs';
import {siteOrigin,sitePage,documentTitle,siteIsOffline,listKeptSites,setKeptSite,reportKeptSite,sitesWithStatus,rememberKeptSiteTitles} from '../../runtime/extension/site-registry.mjs';
import {ControlChannel} from '../../runtime/extension/control-channel.mjs';
import {createControlRpc} from '../../runtime/extension/control-rpc.mjs';
import {summarizeWorkspaces} from '../../runtime/extension/workspace-summary.mjs';

function mockChrome() {
  const local={},session={},calls=[];
  const store = obj => ({async get(key){return {[key]:structuredClone(obj[key])};},
    async set(value){Object.assign(obj,structuredClone(value));}});
  const chrome={storage:{local:store(local),session:store(session)},
    tabs:{async get(id){if(id!==11)throw Error('bad tab');return {id,windowId:1,url:'https://creator.xiaohongshu.com/publish?private=secret',title:'Creator'};},
      async query(){return [];},async create(options){calls.push(['create',options]);return {id:41};}},
    windows:{async update(){}}};
  return {chrome,local,session,calls};
}

const site={id:'https://creator.xiaohongshu.com',url:'https://creator.xiaohongshu.com',enabled:true};
const manifests={xhs:{url_patterns:['https://creator.xiaohongshu.com/*'],actions:{heartbeat:'actions/_heartbeat.mjs'},
  keep_alive:{action:'heartbeat',interval_minutes:30,url:'https://creator.xiaohongshu.com/'}}};
const resolve = entry=>resolveSiteHeartbeat(entry,()=>['xhs'],p=>manifests[p],()=>'/mock/action');

test('kept website stores its page path but not query tokens or lease state',async()=>{
  const {chrome,local}=mockChrome();
  assert.equal(siteOrigin('https://creator.xiaohongshu.com/a?token=secret'),site.id);
  assert.equal(sitePage('https://www.tiktok.com/tiktokstudio/upload?token=secret#draft'),
    'https://www.tiktok.com/tiktokstudio/upload');
  assert.throws(()=>siteOrigin('javascript:alert(1)'),/HTTPS/);
  assert.throws(()=>siteOrigin('https://username:password@example.com/'),/HTTPS/);
  await setKeptSite(chrome,'https://creator.xiaohongshu.com/publish?private=secret',true);
  assert.deepEqual((await listKeptSites(chrome)).map(s=>s.url),[site.id+'/publish']);
  assert.equal(JSON.stringify(local).includes('secret'),false);
  const saved=(await listKeptSites(chrome))[0];
  await reportKeptSite(chrome,{id:site.id,revision:saved.revision,status:'login_required',platform:'xhs'});
  assert.equal((await sitesWithStatus(chrome))[0].status,'login_required');
  await setKeptSite(chrome,site.url,false);
  assert.equal((await listKeptSites(chrome)).length,0);
  await setKeptSite(chrome,site.url,true);
  assert.deepEqual(await reportKeptSite(chrome,{id:site.id,revision:saved.revision,status:'alive'}),{ignored:true});
});

test('platform must explicitly opt in; heartbeat declaration is per site and read-only',()=>{
  assert.deepEqual(resolve(site),{platform:'xhs',action:'heartbeat',url:'https://creator.xiaohongshu.com/',intervalMs:1800000});
  assert.equal(resolve({...site,url:'https://wrong.example',id:'https://wrong.example'}),null);
  assert.equal(resolve({...site,url:'https://creator.xiaohongshu.com/?token=secret'}),null);
  assert.deepEqual(resolve({...site,url:'https://creator.xiaohongshu.com/new/upload'}),
    {platform:'xhs',action:'heartbeat',url:'https://creator.xiaohongshu.com/',intervalMs:1800000});
  const prior=manifests.xhs.keep_alive;
  delete manifests.xhs.keep_alive;
  try {assert.equal(resolve(site),null);}finally{manifests.xhs.keep_alive=prior;}
});

test('scheduler checks one site at a time, handles login-required, throttles retries and defers on busy pool',async()=>{
  let timestamp=1000, allowed=false, runs=0, registration={...site,revision:'one'};
  const reports=[];
  const scheduler=createSiteKeepaliveScheduler({listSites:async()=>[registration],report:async r=>reports.push(r),
    resolve,now:()=>timestamp,canRun:async()=>allowed,run:async()=>{runs++;return {status:'login_required'};}});
  assert.deepEqual(await scheduler.tick(),{deferred:true});
  assert.equal(runs,0);
  allowed=true;
  assert.equal((await scheduler.tick()).status,'login_required');
  assert.equal(runs,1);
  assert.equal(reports[0].status,'login_required');
  timestamp+=1799999;
  assert.deepEqual(await scheduler.tick(),{idle:true});
  assert.equal(runs,1);
  timestamp+=1;
  assert.equal((await scheduler.tick()).status,'login_required');
  assert.equal(runs,2);
  assert.equal(reports[0].paused,false);
  registration={...site,revision:'two'};
  assert.equal((await scheduler.tick()).status,'login_required');
  assert.equal(runs,3);
});

test('scheduler does not guess login success if platform returns no recognized status',async()=>{
  const reports=[];
  const scheduler=createSiteKeepaliveScheduler({listSites:async()=>[site],report:async r=>reports.push(r),
    resolve,run:async()=>({ok:true})});
  await scheduler.tick();
  assert.equal(reports[0].status,'unknown');
});

test('extension popup can toggle only a live leased tab; site opens saved path without query',async()=>{
  const {chrome,calls}=mockChrome();
  let time=5000;
  const channel=new ControlChannel(chrome,()=>time,()=>`request-${time}`);
  await channel.poll([{session_id:'abc',workspace:'WebHelm',tabId:11}]);
  const rpc=createControlRpc({control:channel,chromeApi:chrome,
    manager:{async list(){return {workspaces:[{name:'WebHelm',initialized:true,poolSize:4,idle:3,leased:1}]};}},
    summarizeWorkspaces,scheduleBadge(){}});
  const enabled=await rpc('workspace.control.site.toggle',{sessionId:'abc',enabled:true});
  assert.equal(enabled.id,site.id);
  assert.equal(enabled.sites[0].url,site.id+'/publish');
  assert.equal(enabled.sites[0].title,'Creator');
  const state=await rpc('workspace.control.status');
  assert.equal(state.keptSites[0].id,site.id);
  assert.equal(state.workspaces[0].sessions[0].tab_url,'https://creator.xiaohongshu.com/publish?private=secret');
  assert.deepEqual(await rpc('workspace.control.site.open',{siteId:site.id}),{ok:true,tabId:41,opened:true});
  assert.deepEqual(calls,[['create',{url:site.id+'/publish',active:true}]]);
  // An already-open website may belong to an agent's leased Tab. Manual
  // login must open a separate Tab instead of hijacking that Session.
  chrome.tabs.query=async()=>[{id:11,windowId:1,url:site.id+'/publish'}];
  await rpc('workspace.control.site.open',{siteId:site.id});
  assert.equal(calls.filter(([kind])=>kind==='create').length,2);
  await assert.rejects(rpc('workspace.control.site.toggle',{sessionId:'missing',enabled:true}),/no longer leased/);
  await assert.rejects(rpc('workspace.control.site.open',{siteId:'https://other.example'}),/no longer registered/);
  await rpc('workspace.control.site.remove',{siteId:site.id});
  assert.equal((await rpc('workspace.control.status')).keptSites.length,0);
});


test('keep-alive registration is restricted to the WebHelm workspace, including disabling',async()=>{
  const {chrome}=mockChrome();
  const channel=new ControlChannel(chrome,()=>5000,()=> 'request-1');
  await channel.poll([{session_id:'other',workspace:'Custom',tabId:11}]);
  const rpc=createControlRpc({control:channel,chromeApi:chrome,
    manager:{async list(){return {workspaces:[{name:'Custom',initialized:true,poolSize:3,idle:2,leased:1}]};}},
    summarizeWorkspaces,scheduleBadge(){}});
  for (const enabled of [true,false]) {
    await assert.rejects(rpc('workspace.control.site.toggle',{sessionId:'other',enabled}),
      /only from a WebHelm Session/);
  }
  assert.deepEqual(await listKeptSites(chrome),[]);
});

test('transient failures retry with bounded delay and recover without manual resume',async()=>{
  for (const reason of ['unknown','login_required','error','invalid']) {
    let timestamp=1000,runs=0,registration={...site,revision:'one'};
    const reports=[];
    const scheduler=createSiteKeepaliveScheduler({listSites:async()=>[registration],report:async r=>reports.push(r),
      resolve,now:()=>timestamp,run:async()=>{
        runs++;
        if(runs===1&&reason==='error')throw Error('transient');
        return {status:runs===1?reason:'alive'};
      }});
    const expected=reason==='invalid'?'unknown':reason;
    assert.equal((await scheduler.tick()).status,expected);
    assert.equal(reports.at(-1).paused,false);
    const delay=expected==='login_required'?1800000:300000;
    timestamp+=delay-1;
    assert.deepEqual(await scheduler.tick(),{idle:true});
    timestamp+=1;
    assert.equal((await scheduler.tick()).status,'alive');
    assert.equal(runs,2);
    timestamp+=1800000;
    assert.equal((await scheduler.tick()).status,'alive');
  }
});

test('release failure fences even a new revision and retries only original cleanup',async()=>{
  let timestamp=1000,runs=0,releases=0,registration={...site,revision:'one'};
  const scheduler=createSiteKeepaliveScheduler({listSites:async()=>[registration],report:async()=>{},
    resolve,now:()=>timestamp,recover:async id=>{assert.equal(id,'old-session');return ++releases===2;},
    run:async()=>{runs++;return runs===1?{status:'release_error',releaseSessionId:'old-session'}:{status:'alive'};}});
  assert.equal((await scheduler.tick()).status,'release_error');
  registration={...site,revision:'two'};
  timestamp+=60000;
  assert.deepEqual(await scheduler.tick(),{idle:true});
  assert.equal(runs,1);
  timestamp+=60000;
  assert.equal((await scheduler.tick()).status,'alive');
  assert.equal(runs,2);
});

test('legacy paused failure recovers on daemon restart and old revisions remain fenced',async()=>{
  const {chrome,session}=mockChrome();
  const registered=await setKeptSite(chrome,site.url,true);
  const revision=registered.sites[0].revision;
  await reportKeptSite(chrome,{id:site.id,revision,status:'login_required',paused:true});
  delete session['webhelm.keepalive.status.v1'];
  let runs=0;
  const scheduler=createSiteKeepaliveScheduler({listSites:()=>sitesWithStatus(chrome),report:r=>reportKeptSite(chrome,r),
    resolve,run:async()=>{runs++;return {status:'alive'};}});
  assert.equal((await scheduler.tick()).status,'alive');
  assert.equal(runs,1);
  assert.equal((await sitesWithStatus(chrome))[0].paused,false);
  await setKeptSite(chrome,site.url,true);
  assert.deepEqual(await reportKeptSite(chrome,{id:site.id,revision,status:'login_required',paused:true}),{ignored:true});
  assert.equal((await scheduler.tick()).status,'alive');
  assert.equal(runs,2);
});

test('active-tab add works without a leased session, deduplicates and verifies the current page',async()=>{
  const {chrome}=mockChrome();
  const channel=new ControlChannel(chrome,()=>5000,()=> 'request-1');
  let tab={id:11,url:site.id+'/publish?token=secret',title:'Creator Studio'};
  chrome.tabs.query=async options=>{
    assert.deepEqual(options,{active:true,lastFocusedWindow:true});
    return [tab];
  };
  let badgeUpdates=0;
  const rpc=createControlRpc({control:channel,chromeApi:chrome,manager:{},summarizeWorkspaces,
    scheduleBadge(){badgeUpdates++;}});
  const args={tabId:11,origin:site.id,url:site.id+'/publish'};
  const added=await rpc('workspace.control.site.addActive',args);
  assert.equal(added.sites[0].title,'Creator Studio');
  assert.equal(added.sites[0].url,args.url);
  assert.equal(JSON.stringify(added).includes('secret'),false);
  const revision=added.sites[0].revision;
  assert.equal((await rpc('workspace.control.site.addActive',args)).sites[0].revision,revision);
  tab={...tab,url:site.id+'/other'};
  await assert.rejects(rpc('workspace.control.site.addActive',args),/Active HTTPS tab changed/);
  assert.equal((await listKeptSites(chrome)).length,1);
  await rpc('workspace.control.site.resume',{siteId:site.id});
  assert.equal((await listKeptSites(chrome))[0].title,'Creator Studio');
  assert.equal(badgeUpdates,2);
  tab={id:11,url:'chrome://settings/',title:'Settings'};
  await assert.rejects(rpc('workspace.control.site.addActive',args),/Active HTTPS tab changed/);
});
test('offline means confirmed login required, never inconclusive heartbeat',()=>{
  assert.equal(siteIsOffline({status:'login_required'}),true);
  assert.equal(siteIsOffline({status:'failed',reason:'login_required'}),true);
  for(const status of ['failed','unknown','error','release_error','alive','pending','unsupported'])
    assert.equal(siteIsOffline({status}),false,status);
  assert.equal(documentTitle('https://example.com/?token=private'),'');
  assert.equal(documentTitle('  Example document  '),'Example document');
});


test('legacy registration learns a matching title, persists it without a tab, and preserves revision',async()=>{
  const {chrome}=mockChrome();
  const {sites:[registered]}=await setKeptSite(chrome,site.id+'/new/note-manager',true);
  await rememberKeptSiteTitles(chrome,[
    {url:site.id+'/other',title:'Unrelated page'},
    {url:registered.url+'?ignored=1',title:'小红书创作服务平台'}
  ]);
  await rememberKeptSiteTitles(chrome,[]);
  await rememberKeptSiteTitles(chrome,[{url:registered.url,title:site.id},
    {url:registered.url,title:'creator.xiaohongshu.com'}]);
  const [saved]=await sitesWithStatus(chrome);
  assert.equal(saved.title,'小红书创作服务平台');
  assert.equal(saved.revision,registered.revision);
  assert.equal(saved.addedAt,registered.addedAt);
  assert.equal(saved.status,'pending');
  const resumed=await setKeptSite(chrome,registered.url,true);
  assert.equal(resumed.sites[0].title,saved.title);
});

test('heartbeat title is same-origin display metadata, survives session release, and only alive can replace it',async()=>{
  const {chrome}=mockChrome();
  const {sites:[registered]}=await setKeptSite(chrome,site.url,true,'Previous title');
  assert.equal(heartbeatPageTitle({url:site.id+'/new/note-manager',title:'小红书创作服务平台'},site.id),'小红书创作服务平台');
  assert.equal(heartbeatPageTitle({url:'https://example.org/',title:'Other site'},site.id),'');
  assert.equal(heartbeatPageTitle({url:site.url,title:site.id},site.id),'');
  const scheduler=createSiteKeepaliveScheduler({
    listSites:()=>sitesWithStatus(chrome),report:r=>reportKeptSite(chrome,r),resolve,
    run:async()=>({status:'alive',title:'小红书创作服务平台'})
  });
  assert.equal((await scheduler.tick()).status,'alive');
  let [saved]=await sitesWithStatus(chrome);
  assert.equal(saved.title,'小红书创作服务平台');
  assert.equal(saved.revision,registered.revision);
  for(const [status,title] of [['failed','Login page'],['alive',''],['alive',site.url]]) {
    await reportKeptSite(chrome,{id:site.id,revision:registered.revision,status,title});
    assert.equal((await listKeptSites(chrome))[0].title,saved.title);
  }
  await setKeptSite(chrome,site.url,false);
  assert.deepEqual(await reportKeptSite(chrome,{id:site.id,revision:registered.revision,status:'alive',title:'Stale'}),{ignored:true});
  assert.deepEqual(await listKeptSites(chrome),[]);
});

test('concurrent title refresh and registry removal never resurrect a removed site',async()=>{
  const {chrome}=mockChrome();
  await setKeptSite(chrome,site.url,true);
  await Promise.all([
    rememberKeptSiteTitles(chrome,[{url:site.url,title:'Creator'}]),
    setKeptSite(chrome,site.url,false),
    rememberKeptSiteTitles(chrome,[{url:site.url,title:'Late title'}])
  ]);
  assert.deepEqual(await listKeptSites(chrome),[]);
});

test('scoped diagnostic tick does not check unrelated registrations or reset their schedule',async()=>{
 const other={id:'https://other.example',url:'https://other.example',enabled:true,revision:'two'};
 const first={...site,revision:'one'};
 const runs=[],reports=[];
 const scheduler=createSiteKeepaliveScheduler({
  listSites:async()=>[first,other],
  resolve:s=>({platform:'fixture',action:'heartbeat',url:s.url,intervalMs:1800000}),
  now:()=>1000,
  report:async r=>reports.push(r.id),
  run:async p=>{runs.push(p.site.id);return {status:'alive'};}
 });
 assert.equal((await scheduler.tick({siteIds:[other.id]})).id,other.id);
 assert.equal((await scheduler.tick({siteIds:[first.id]})).id,first.id);
 assert.deepEqual(await scheduler.tick(),{idle:true});
 assert.deepEqual(runs,[other.id,first.id]);
 assert.deepEqual(reports,runs);
});
