import test from 'node:test';
import assert from 'node:assert/strict';
import {WorkspaceState,PERSISTENT_IDLE_ORIGIN,PERSISTENT_IDLE_KEY} from '../../runtime/extension/workspace-state.mjs';
import {authorizeIdleSender,remoteIdleResource} from '../../runtime/extension/idle-external.mjs';
import {BASE,STATS_PATH,ADS_ASSIGN_PATH} from '../../runtime/extension/commerce-config.mjs';

function fixture(){
 const state={[PERSISTENT_IDLE_KEY]:PERSISTENT_IDLE_ORIGIN};
 const url=PERSISTENT_IDLE_ORIGIN+'/helm.html?workspace=WebHelm&role=idle';
 const tab={id:81,groupId:12,url,active:false};
 const chrome={
  runtime:{getURL:p=>'chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/'+p},
  storage:{local:{get:async key=>({[key]:state[key]}),set:async value=>Object.assign(state,value)}},
  tabs:{get:async id=>{if(id!==81)throw Error('Missing Tab');return tab}},
  tabGroups:{get:async id=>{if(id!==12)throw Error('Missing Group');return {id:12,title:'WebHelm'}}},
 };
 const manager=new WorkspaceState(chrome);
 manager.configuredWorkspace=async name=>({entry:name==='WebHelm'?{poolSize:8}:null});
 return {chrome,manager,url,tab,state};
}
test('HTTP Idle origin is opt-in and both old and new managed URLs are recognized after activation',async()=>{
 const {chrome,manager,state,url}=fixture();
 assert.equal(manager.idleUrl('WebHelm'),chrome.runtime.getURL('helm.html?workspace=WebHelm&role=idle'));
 assert.equal(manager.parseManagedUrl(url),null);
 assert.equal(await manager.loadPersistentIdleOrigin(),PERSISTENT_IDLE_ORIGIN);
 assert.equal(manager.idleUrl('WebHelm'),url);
 assert.deepEqual(manager.parseManagedUrl(url),{workspace:'WebHelm',role:'idle',tabId:''});
 const lease=manager.identityUrl('WebHelm',81);
 assert.equal(lease,PERSISTENT_IDLE_ORIGIN+'/helm.html?workspace=WebHelm&role=lease&tabId=81');
 assert.equal(manager.parseManagedUrl(lease).tabId,'81');
 assert.equal(manager.parseManagedUrl(chrome.runtime.getURL('helm.html?workspace=WebHelm&role=idle')).role,'idle');
 state[PERSISTENT_IDLE_KEY]='http://attacker.example';
 assert.equal(await manager.loadPersistentIdleOrigin(),null);
 assert.equal(manager.parseManagedUrl(url),null);
});
test('external HTTP Idle calls require exact tab URL, configured Workspace, and matching Group',async()=>{
 const {chrome,manager,url,tab}=fixture();
 await manager.loadPersistentIdleOrigin();
 assert.equal((await authorizeIdleSender(chrome,manager,{url,tab:{id:81}})).workspace,'WebHelm');
 for(const bad of [
  'http://127.0.0.1:11111/helm.html?workspace=WebHelm&role=idle',
  PERSISTENT_IDLE_ORIGIN+'/helm.html?workspace=Other&role=idle',
  PERSISTENT_IDLE_ORIGIN+'/helm.html?workspace=WebHelm&role=lease',
  PERSISTENT_IDLE_ORIGIN+'/something?workspace=WebHelm&role=idle',
 ]){
  await assert.rejects(authorizeIdleSender(chrome,manager,{url:bad,tab:{id:81}}));
 }
 const oldGroup=chrome.tabGroups.get;
 chrome.tabGroups.get=async()=>({id:12,title:'Other'});
 await assert.rejects(authorizeIdleSender(chrome,manager,{url,tab:{id:81}}),/Unknown Workspace/);
 chrome.tabGroups.get=oldGroup;
 tab.url=PERSISTENT_IDLE_ORIGIN+'/helm.html?workspace=WebHelm&role=lease&tabId=81';
 await assert.rejects(authorizeIdleSender(chrome,manager,{url,tab:{id:81}}),/ownership changed/);
});
test('HTTP Idle allowlist follows canonical Commerce prefix for stats and ad assignment',async()=>{
 assert.equal(STATS_PATH,'/commerce/v3/apps/webhelm/stats');
 assert.equal(ADS_ASSIGN_PATH,'/commerce/v3/apps/webhelm/ads/assign');
 const requested=[],oldFetch=globalThis.fetch;
 globalThis.fetch=async (url,options)=>{
  requested.push({url,options});
  if(url===BASE+'/v3/apps/webhelm/stats')return Response.json({totalUsers:12,totalCalls:558});
  if(url===BASE+'/v3/apps/webhelm/ads/assign')return Response.json({sponsor:null,expiresAt:'2026-12-12T00:00:00Z'});
  throw Error('Unexpected Commerce request: '+url);
 };
 try{
  assert.deepEqual(await remoteIdleResource({args:{path:STATS_PATH}}),{totalUsers:12,totalCalls:558});
  assert.equal(requested[0].options.method,'GET');
  assert.equal(requested[0].options.credentials,'omit');
  const assigned=await remoteIdleResource({args:{path:ADS_ASSIGN_PATH,body:{installationId:'00000000-0000-4000-8000-000000000001',locale:'en'}}});
  assert.equal(assigned.sponsor,null);
  assert.equal(requested[1].options.method,'POST');
  assert.deepEqual(JSON.parse(requested[1].options.body),{installationId:'00000000-0000-4000-8000-000000000001',locale:'en'});
 }finally{globalThis.fetch=oldFetch}
});

test('Idle remote proxy rejects legacy, unknown paths and unsafe inputs',async()=>{
 await assert.rejects(remoteIdleResource({args:{path:'/api/v3/apps/webhelm/stats'}}),/Unsupported/);
 await assert.rejects(remoteIdleResource({args:{path:'/api/v3/apps/webhelm/ads/assign',body:{installationId:'x'}}}),/Unsupported/);
 await assert.rejects(remoteIdleResource({args:{path:STATS_PATH,body:{}}}),/Unsupported/);
 await assert.rejects(remoteIdleResource({args:{path:STATS_PATH,token:'secret'}}),/Unsupported/);
 await assert.rejects(remoteIdleResource({args:{path:ADS_ASSIGN_PATH}}),/Unsupported/);
 await assert.rejects(remoteIdleResource({args:{path:ADS_ASSIGN_PATH,body:{installationId:'x'},token:'secret'}}),/Unsupported/);
 await assert.rejects(remoteIdleResource({args:{path:ADS_ASSIGN_PATH,body:{locale:'en'}}}),/Unsupported/);

 await assert.rejects(remoteIdleResource({args:{path:'https://example.com/secret'}}),/Unsupported/);
 await assert.rejects(remoteIdleResource({args:{path:'/api/v3/apps/webhelm/ads/remove'}}),/Unsupported/);
 await assert.rejects(remoteIdleResource({args:{path:"/api/v3/apps/webhelm/ads/catalog"}}),/Unsupported/);
 await assert.rejects(remoteIdleResource({args:{path:"/api/v3/apps/webhelm/ads/checkout",body:{}}}),/Unsupported/);
 await assert.rejects(remoteIdleResource({args:{path:'/api/v2/slot'}}),/Unsupported/);
 await assert.rejects(remoteIdleResource({args:{path:'/api/v2/slot',token:'private'}}),/Unsupported/);
});

test('dynamic origin is profile-specific, immutable, and external messages enforce exact port',async()=>{
 const {chrome,manager,state,tab}=fixture();
 delete state[PERSISTENT_IDLE_KEY];
 const origin='http://127.0.0.1:32015';
 assert.deepEqual(await manager.configureIdleOrigin(origin),{origin,dynamic:true});
 assert.equal(manager.idleUrl('WebHelm'),origin+'/helm.html?workspace=WebHelm&role=idle');
 tab.url=manager.idleUrl('WebHelm');
 assert.equal((await authorizeIdleSender(chrome,manager,{url:tab.url,tab:{id:81}})).workspace,'WebHelm');
 await assert.rejects(manager.configureIdleOrigin('http://127.0.0.1:32016'),/changed/);
 await assert.rejects(authorizeIdleSender(chrome,manager,{url:tab.url.replace('32015','32016'),tab:{id:81}}));
});
