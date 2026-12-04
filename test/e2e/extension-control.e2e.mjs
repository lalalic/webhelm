import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {stageExtension,EXTENSION_ID} from '../../runtime/extension-manager.mjs';
import {chromeLaunchArgs,chromeMajor as detectChromeMajor} from '../../runtime/chrome.mjs';

const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
let testedRuntime=process.env.WEBHELM_TEST_RUNTIME_ROOT?path.resolve(process.env.WEBHELM_TEST_RUNTIME_ROOT):repo;
const RUNTIME_VERSION=JSON.parse(fs.readFileSync(path.join(testedRuntime,'package.json'),'utf8')).version;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-rename-e2e-'));
const browserLog=fs.openSync(path.join(root,'browser.log'),'a');
const daemonLog=fs.openSync(path.join(root,'daemon.log'),'a');
// macOS headless Chrome ignores --lang when the system UI is English.
// Exercise the Chinese catalog with the real native i18n loader in a private
// Runtime copy, without modifying the production catalog or OS preferences.
let stage=stageExtension;
if(process.env.WEBHELM_I18N_ZH_FIXTURE==='1'){
  assert.equal(process.env.WEBHELM_I18N_ONLY,'1');
  assert.equal(process.env.WEBHELM_TEST_LOCALE,'zh-CN');
  const fixture=path.join(root,'zh-runtime');
  fs.mkdirSync(fixture);
  for(const name of ['runtime','bin'])fs.cpSync(path.join(testedRuntime,name),path.join(fixture,name),{recursive:true});
  fs.copyFileSync(path.join(testedRuntime,'package.json'),path.join(fixture,'package.json'));
  fs.symlinkSync(path.join(testedRuntime,'node_modules'),path.join(fixture,'node_modules'),'dir');
  const locales=path.join(fixture,'runtime/extension/_locales');
  fs.copyFileSync(path.join(locales,'zh_CN/messages.json'),path.join(locales,'en/messages.json'));
  testedRuntime=fixture;
  stage=(await import(path.join(fixture,'runtime/extension-manager.mjs'))).stageExtension;
  console.log('CHINESE CATALOG FIXTURE: native message loader; OS UI language unchanged');
}
const extension=stage(path.join(root,'extension'));
// One explicitly opted-in mock platform verifies the full daemon -> platform
// Action -> Extension status path without contacting a real authenticated site.
const mockPlatforms=path.join(root,'platforms');
const mockPlatform=path.join(mockPlatforms,'e2e-platform');
fs.mkdirSync(path.join(mockPlatform,'actions'),{recursive:true});
fs.writeFileSync(path.join(mockPlatform,'manifest.yaml'),`platform: e2e-platform
url_patterns:
  - https://example.invalid/*
actions:
  heartbeat: actions/_heartbeat.mjs
keep_alive:
  action: heartbeat
  interval_minutes: 30
  url: https://example.invalid/
`);
fs.writeFileSync(path.join(mockPlatform,'actions','_heartbeat.mjs'),
  `export default async function heartbeat(){return {status:'login_required'};}\n`);
// Exercise the generic Queue IPC and real SQLite store without making a
// real ChatGPT submission. The isolated queue scheduler is paused.
const mockChat=path.join(mockPlatforms,'chatgpt');
fs.mkdirSync(path.join(mockChat,'actions'),{recursive:true});
fs.mkdirSync(path.join(mockChat,'queues'),{recursive:true});
fs.writeFileSync(path.join(mockChat,'manifest.yaml'),`platform: chatgpt
actions:
  new-turn: actions/_new_turn.mjs
  validate-new-turn-ready: actions/_validate_new_turn_ready.mjs
`);
fs.writeFileSync(path.join(mockChat,'actions/_new_turn.mjs'),
  "export async function run(){throw Error('isolated paused queue must never send');}");
fs.writeFileSync(path.join(mockChat,'actions/_validate_new_turn_ready.mjs'),
  "export async function run(){return false;}");
fs.writeFileSync(path.join(mockChat,'queues/new-turn.mjs'),`export default {
  action:'new-turn',validate:'validate-new-turn-ready',
  group:c=>c.thread_id,title:c=>String(c.message).split('\\n',1)[0],
  url:c=>'https://chatgpt.com/c/'+encodeURIComponent(c.thread_id)
};`);
const port=await new Promise((resolve,reject)=>{
  const server=net.createServer();server.once('error',reject);
  server.listen(0,'127.0.0.1',()=>{const p=server.address().port;server.close(()=>resolve(p));});
});
const env={...process.env,WEBHELM_CONFIG_ROOT:path.join(root,'config'),
  WEBHELM_LOCAL_ROOT:path.join(root,'local'),WEBHELM_RUNTIME_DIR:path.join(root,'runtime'),
  WEBHELM_SOCKET:path.join(root,'runtime','session-node.sock'),
  WEBHELM_LOCK:path.join(root,'runtime','session-node.lock'),
  WEBHELM_CDP_URL:`http://127.0.0.1:${port}`,
  WEBHELM_EXTENSION_HOME:extension.path,
  WEBHELM_QUEUE_PAUSED:'1',
  WEBHELM_PLATFORM_DIR:mockPlatforms,WEBHELM_PACKS_HOME:path.join(root,'registry'),WEBHELM_SITE_HEARTBEAT_POLL_MS:'1000'};
if(process.env.WEBHELM_PUBLIC_USER_ONLY==='1'){
  delete env.WEBHELM_PLATFORM_DIR;
  env.WEBHELM_ACTIONS_HOME=path.join(root,'actions');
  env.WEBHELM_PACKS_HOME=path.join(root,'registry');
  env.GIT_TERMINAL_PROMPT='0';
}
const browserPath=process.env.WEBHELM_TEST_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const chromeMajor=detectChromeMajor(browserPath);
const launchArgs=chromeLaunchArgs(path.join(root,'chrome'),port,extension.path,chromeMajor);
const locale=process.env.WEBHELM_TEST_LOCALE;
const chrome=spawn(browserPath,[...launchArgs.slice(0,-1),'--headless=new','--disable-gpu',...(locale?['--lang='+locale]:[]),'about:blank'],
  {stdio:['ignore',browserLog,browserLog]});
const helpersDir=path.join(env.WEBHELM_LOCAL_ROOT,'helpers');
fs.mkdirSync(helpersDir,{recursive:true});
fs.writeFileSync(path.join(helpersDir,'diagnostics.mjs'),
  "export default {name:'layout_diagnostics',async execute(sdk){return sdk.cdp('Page.getLayoutMetrics')}};");
fs.writeFileSync(path.join(helpersDir,'policy-test.mjs'),
  "export default {name:'policy_test',async execute(sdk){try{await sdk.cdp('Target.createTarget',{url:'about:blank'});return false}catch(e){return /prohibited/.test(e.message)}}};");
let daemon, ws, seq=0;
const pending=new Map();
async function waitFor(fn,label,retries=80){
  for(let i=0;i<retries;i++){
    try {const result=await fn();if(result)return result;} catch{}
    await sleep(170);
  }
  throw Error('Timed out waiting for '+label);
}
function connect(wsUrl){
  return new Promise((resolve,reject)=>{
    ws=new WebSocket(wsUrl);
    ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});
    ws.addEventListener('message',event=>{
      const data=JSON.parse(event.data);if(!data.id)return;
      const task=pending.get(data.id);if(!task)return;pending.delete(data.id);
      data.error?task.reject(Error(data.error.message)):task.resolve(data.result);
    });
  });
}
async function cdp(method,params={},sid){
  const id=++seq;
  const promise=new Promise((resolve,reject)=>pending.set(id,{resolve,reject}));
  ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));
  return Promise.race([promise,sleep(chromeMajor<=138?30000:12000).then(()=>{pending.delete(id);throw Error('CDP timeout: '+method)})]);
}
const attach=async tid=>(await cdp('Target.attachToTarget',{targetId:tid,flatten:true})).sessionId;
async function evaluate(sid,expr){
  const result=await cdp('Runtime.evaluate',{expression:expr,returnByValue:true,awaitPromise:true},sid);
  if(result.exceptionDetails)throw Error(JSON.stringify(result.exceptionDetails));
  return result.result?.value;
}
async function mouseClick(sid,selector){
  // Older headless Chrome can suspend input for a background extension tab.
  await cdp("Page.bringToFront",{},sid);
  const rect=await evaluate(sid,`(()=>{const r=document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect();return r&&{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  assert.ok(rect,`visible element ${selector}`);
  await cdp('Input.dispatchMouseEvent',{type:'mouseMoved',x:rect.x,y:rect.y},sid);
  await cdp('Input.dispatchMouseEvent',{type:'mousePressed',x:rect.x,y:rect.y,button:'left',clickCount:1},sid);
  await sleep(1_700); // Cross the popup's 1.5-second refresh while the press is held.
  await cdp('Input.dispatchMouseEvent',{type:'mouseReleased',x:rect.x,y:rect.y,button:'left',clickCount:1},sid);
}
async function rpc(workerSid,method,args={}){
  const value=await evaluate(workerSid,`globalThis.browserWorkspaceManagerRpc(${JSON.stringify({method,args})})`);
  if(!value?.ok)throw Error('Extension RPC '+method+' '+JSON.stringify(value));
  return value.result;
}
async function request(payload){
  return new Promise((resolve,reject)=>{
    const connection=net.createConnection(env.WEBHELM_SOCKET);
    let data='';
    connection.setEncoding('utf8');
    connection.on('connect',()=>connection.write(JSON.stringify(payload)+'\n'));
    connection.on('data',chunk=>data+=chunk);
    connection.on('end',()=>{
      try {const item=JSON.parse(data);item.error?reject(Error(item.error)):resolve(item);}
      catch(error){reject(error);}
    });
    connection.on('error',reject);
  });
}
try {
  const wsUrl=await waitFor(async()=>{
    const res=await fetch(env.WEBHELM_CDP_URL+'/json/version');
    return (await res.json()).webSocketDebuggerUrl;
  },'isolated Chrome');
  await connect(wsUrl);
  if(chromeMajor>138){
    const loaded=await cdp('Extensions.loadUnpacked',{path:extension.path});
    assert.equal(loaded.id,EXTENSION_ID);
  }

  const worker=await waitFor(async()=>(await cdp('Target.getTargets')).targetInfos.find(
    target=>target.type==='service_worker' && target.url.includes(EXTENSION_ID)), 'Extension worker');
  let workerSid=await attach(worker.targetId);
  await waitFor(()=>rpc(workerSid,'workspace.list'),'extension worker ready');
  const pinned=await evaluate(workerSid,"chrome.tabs.create({url:'about:blank',pinned:true,active:false})");
  assert.equal(pinned.pinned,true);
  const legacy=await waitFor(()=>rpc(workerSid,'workspace.ensure',{name:'Harness',poolSize:4}),'legacy Harness created');
  console.log('Legacy Harness group created');
  const ordinary=await evaluate(workerSid,"chrome.tabs.create({url:'about:blank',active:false})");
  const beforeMigration=await evaluate(workerSid,`chrome.tabs.query({windowId:${pinned.windowId}}).then(tabs=>tabs.map(({id,index,groupId})=>({id,index,groupId})).sort((a,b)=>a.index-b.index))`);
  const legacyIndex=beforeMigration.find(tab=>tab.groupId===legacy.groupId)?.index;
  assert.ok(Number.isInteger(legacyIndex),'legacy group exists in the original tab strip');
  await cdp('Target.detachFromTarget',{sessionId:workerSid});

  let expectedAutoCommit=null;
  if(process.env.WEBHELM_TEST_AUTO_UPDATE==='1'){
    assert.equal(process.env.WEBHELM_PUBLIC_USER_ONLY,'1');
    const {installRegistryPack}=await import('../../runtime/registry-packs.mjs');
    const response=await fetch('https://api.github.com/repos/lalalic/webhelm-actions/commits/main',{headers:{'user-agent':'webhelm-e2e'}});
    assert.ok(response.ok);
    const head=await response.json();
    expectedAutoCommit=head.sha;
    const older=head.parents[0].sha;
    assert.notEqual(older,expectedAutoCommit);
    await installRegistryPack('webhelm-actions',older,{root:env.WEBHELM_PACKS_HOME});
    assert.equal(path.basename(fs.realpathSync(path.join(env.WEBHELM_PACKS_HOME,'webhelm-actions','current'))),older);
    console.log('AUTO UPDATE: seeded earlier official GitHub commit '+older.slice(0,8));
  }
  fs.mkdirSync(env.WEBHELM_RUNTIME_DIR,{recursive:true});
  daemon=spawn(process.execPath,[path.join(testedRuntime,'runtime/node-daemon.mjs'),'daemon'],{
    env,stdio:['ignore',daemonLog,daemonLog]
  });
  await waitFor(async()=>fs.existsSync(env.WEBHELM_SOCKET) && (await request({op:'ping'})).ok, 'daemon');
  if(expectedAutoCommit){
    await waitFor(()=>path.basename(fs.realpathSync(path.join(env.WEBHELM_PACKS_HOME,'webhelm-actions','current')))===expectedAutoCommit,'official daemon automatic GitHub update',600);
    // Verify that queue refresh completed and ordinary commands can run.
    await waitFor(async()=>(await request({op:'capacity'})).available>=0,'official auto-update activation finished',300);
    console.log('AUTO UPDATE PASS: daemon selected actual latest GitHub commit '+expectedAutoCommit.slice(0,8)+' without a manual update command');
  }
  const first=await Promise.race([request({op:'start'}),sleep(15000).then(()=>{throw Error('Isolated daemon Session did not start');})]);
  assert.equal(first.workspace,'WebHelm');
  if(process.env.WEBHELM_I18N_ONLY==='1'){
    const zh=locale==='zh-CN';
    const nav=await request({op:'exec',session_id:first.session_id,code:"await goto_url('data:text/html,%3Ctitle%3ELocale%20test%3C%2Ftitle%3E')"});
    assert.equal(nav.ok,true);
    const target=await cdp('Target.createTarget',{url:`chrome-extension://${EXTENSION_ID}/popup.html`});
    const sid=await attach(target.targetId);
    await waitFor(()=>evaluate(sid,`document.querySelector('.workspace-title button svg')!==null && !document.querySelector('.workspace-title button').disabled`),'localized clear icon and active session');
    const state=await evaluate(sid,`({locale:chrome.i18n.getUILanguage(),lang:document.documentElement.lang,heading:document.querySelector('.keepalive-heading strong').textContent,clear:document.querySelector('.workspace-title button').getAttribute('aria-label'),stats:document.querySelector('.workspace-details').textContent,icon:!!document.querySelector('.workspace-title button svg'),text:document.querySelector('.workspace-title button').textContent})`);
    console.log('LOCALIZED POPUP',JSON.stringify(state));
    assert.equal(state.heading,zh?'保活站点':'Keep Alive Sites');
    assert.equal(state.lang,zh?'zh-CN':'en');
    assert.equal(state.clear,zh?'清理会话':'Clear sessions');
    assert.equal(state.text,'');assert.equal(state.icon,true);
    assert.match(state.stats,zh?/1 个会话/:/1 session/);
    await evaluate(sid,"document.querySelector('.workspace-title button').click()");
    assert.match(await evaluate(sid,"document.querySelector('#confirm-text').textContent"),zh?/停止“WebHelm”中的所有会话/:/Stop all sessions in "WebHelm"/);
    await evaluate(sid,"document.getElementById('cancel').click()");
    assert.equal((await request({op:'list'})).session_count,1);
    const advance=await cdp('Target.createTarget',{url:`chrome-extension://${EXTENSION_ID}/actions.html`});
    const advanceSid=await attach(advance.targetId);
    await waitFor(()=>evaluate(advanceSid,`document.readyState==='complete' && document.getElementById('usage-tab')?.textContent===${JSON.stringify(zh?'用量':'Usage')}`),'localized Advance loaded');
    assert.equal(await evaluate(advanceSid,"document.getElementById('usage-tab').textContent"),zh?'用量':'Usage');
    assert.equal(await evaluate(advanceSid,"document.getElementById('topup').textContent"),zh?'充值':'Top up');
    assert.equal(await evaluate(advanceSid,"document.getElementById('search').placeholder"),zh?'搜索平台和操作':'Search platforms and actions');
    const idle=await cdp('Target.createTarget',{url:`chrome-extension://${EXTENSION_ID}/helm.html?workspace=I18n&role=idle`});
    const idleSid=await attach(idle.targetId);
    await waitFor(()=>evaluate(idleSid,`document.title==='WebHelm · Idle' && document.getElementById('reserve-heading')?.textContent===${JSON.stringify(zh?'预订广告位':'Reserve ad space')}`),'localized ad page loaded');
    assert.equal(await evaluate(idleSid,"document.getElementById('reserve-heading').textContent"),zh?'预订广告位':'Reserve ad space');
    assert.equal(await evaluate(idleSid,"document.title"),'WebHelm · Idle');
    await request({op:'stop',session_id:first.session_id});
    console.log('I18N E2E PASS',locale||'default');
  }else if(process.env.WEBHELM_LOCAL_CREDITS_ONLY==='1'){
    const {LocalCredits}=await import('../../runtime/local-credits.mjs');
    const local=new LocalCredits(path.join(env.WEBHELM_CONFIG_ROOT,'credits.sqlite3'));
    const paidFixture=process.env.WEBHELM_TEST_PAID_ORDER_FILE;
    const initial=paidFixture?500:20;
    if(paidFixture){
      const fixture=JSON.parse(fs.readFileSync(paidFixture,'utf8'));
      assert.equal(local.status().balance,0);
      // Transfer only an isolated pending payment identity, not a balance.
      local.db.prepare('UPDATE wallet SET id=?').run(fixture.walletId);
      local.db.prepare('INSERT INTO pending_topups(id,cents) VALUES(?,500)').run(fixture.id);
      local.close();
      const target=await cdp('Target.createTarget',{url:`chrome-extension://${EXTENSION_ID}/actions.html`});
      const sid=await attach(target.targetId);
      await waitFor(()=>evaluate(sid,"document.getElementById('balance')?.textContent==='500' && !document.getElementById('reload').disabled"),'actual signed receipt automatically imported via Advance',250);
      const dir=process.env.WEBHELM_USER_EVIDENCE_DIR;
      if(dir){fs.mkdirSync(dir,{recursive:true});const image=await cdp('Page.captureScreenshot',{format:'png'},sid);fs.writeFileSync(path.join(dir,'stripe-topup-neo-master.png'),Buffer.from(image.data,'base64'));}
      await evaluate(sid,"document.getElementById('usage-tab').click()");
      await waitFor(()=>evaluate(sid,"!document.getElementById('usage-panel').hidden && !document.getElementById('usage-refresh').disabled"),'receipt recheck via Usage',200);
      assert.equal((await request({op:'credits-status'})).balance,500);
      await cdp('Target.closeTarget',{targetId:target.targetId});
    }else{
      // Isolated local regression fixture only, no real user balance or payment.
      local.db.prepare('UPDATE wallet SET balance=20').run();
      local.close();
    }
    fs.writeFileSync(path.join(mockPlatform,'manifest.yaml'),`platform: e2e-platform
display_name: E2E Platform
tags: [browser]
actions:
  free: actions/free.mjs
  three:
    path: actions/paid.mjs
    credits: 3
    title: Three credits
    description: Read the fixture page.
    fields:
      query:
        type: string
        description: Optional search text.
        max_chars: 120
    tags: [automation]
  seven:
    path: actions/paid.mjs
    credits: 7
  failure:
    path: actions/failure.mjs
    credits: 4
  expensive:
    path: actions/paid.mjs
    credits: 1000
`);
    fs.writeFileSync(path.join(mockPlatform,'actions','free.mjs'),"export async function run({helpers}){return helpers.page_info()}");
    fs.writeFileSync(path.join(mockPlatform,'actions','paid.mjs'),"export async function run({helpers}){await new Promise(r=>setTimeout(r,1500));return {...await helpers.page_info(),ok:true}}");
    fs.writeFileSync(path.join(mockPlatform,'actions','failure.mjs'),"export async function run(){throw Error('synthetic failure')}");
    const run=action=>request({op:'platform-run',platform:'e2e-platform',action,auto_session:true,url:'https://webhelm.qili2.com/docs',config:{}});
    await request({op:'stop',session_id:first.session_id});
    const free=await run('free');assert.equal(free.result.ok,true);assert.equal(free.result.credits.charged,0);
    const three=run('three');
    await sleep(500);
    assert.equal((await request({op:'credits-status'})).balance,initial,'wallet balance must remain unchanged during execution');
    assert.equal((await three).result.credits.charged,3);
    assert.equal((await run('seven')).result.credits.charged,7);
    assert.equal((await run('failure')).result.ok,false);
    assert.equal((await run('expensive')).result.ok,false);
    const manifestFile=path.join(mockPlatform,'manifest.yaml'),originalManifest=fs.readFileSync(manifestFile,'utf8');
    fs.writeFileSync(path.join(mockPlatform,'actions','ambiguous.mjs'),"export async function run(){return {status:'login_required'}}");
    fs.writeFileSync(path.join(mockPlatform,'actions','heartbeat-test.mjs'),"export async function run(){return {status:'alive'}}");
    fs.writeFileSync(manifestFile,originalManifest+"\n  ambiguous:\n    path: actions/ambiguous.mjs\n    credits: 4\n  heartbeat: actions/heartbeat-test.mjs\n");
    const ambiguous=await run('ambiguous');assert.equal(ambiguous.result.credits.charged,0);
    const heartbeat=await run('heartbeat');assert.equal(heartbeat.result.credits.charged,0);
    fs.writeFileSync(manifestFile,originalManifest);
    const wallet=await request({op:'credits-status'});
    assert.equal(wallet.balance,initial-10);
    assert.ok(!wallet.history.some(x=>x.action==='heartbeat'));
    assert.equal(wallet.history.find(x=>x.action==='ambiguous').state,'released');
    assert.equal(wallet.history.filter(x=>x.state==='completed').reduce((n,x)=>n+x.credits,0),10);
    assert.equal(wallet.history.find(x=>x.action==='failure').state,'released');
    assert.ok(!wallet.history.some(x=>x.action==='expensive'));
    assert.equal((await request({op:'list'})).sessions.length,0);
    const target=await cdp('Target.createTarget',{url:`chrome-extension://${EXTENSION_ID}/actions.html`});
    const sid=await attach(target.targetId);
    await waitFor(()=>evaluate(sid,`document.getElementById("balance")?.textContent===${JSON.stringify(String(initial-10))}`) ,'local wallet UI readback',100);
    await waitFor(()=>evaluate(sid,"!document.getElementById('reload').disabled"),'Advance initial load finished',180);
    await evaluate(sid,"document.getElementById('usage-tab').click()");
    await waitFor(()=>evaluate(sid,"!document.getElementById('usage-panel').hidden && document.getElementById('usage-credits').textContent==='10' && document.getElementById('usage-runs').textContent==='3'"),'real usage chart',150);
    assert.equal(await evaluate(sid,"document.querySelectorAll('#usage-chart .chart-column').length"),30);
    assert.equal(await evaluate(sid,"document.querySelectorAll('#usage-chart .chart-bar').length"),30);
    assert.ok(await evaluate(sid,"document.getElementById('history').innerText.includes('e2e-platform/seven')"));
    await waitFor(()=>evaluate(sid,"!document.getElementById('usage-refresh').disabled"),'Usage refresh finished',180);
    assert.equal(await evaluate(sid,"!!document.querySelector('#stats-consent,#ads-stats-consent')"),false);
    assert.ok(await evaluate(sid,"!!document.getElementById('statistics-note')"));
    assert.equal((await request({op:'stats-status'})).enabled,false);
    const dir=process.env.WEBHELM_USER_EVIDENCE_DIR;
    if(dir){fs.mkdirSync(dir,{recursive:true});const image=await cdp('Page.captureScreenshot',{format:'png'},sid);fs.writeFileSync(path.join(dir,paidFixture?'stripe-spend-neo-master.png':`local-credits-${process.env.WEBHELM_TEST_NODE||'neo-master'}.png`),Buffer.from(image.data,'base64'));}
    await cdp('Target.closeTarget',{targetId:target.targetId});
    const menu=await cdp('Target.createTarget',{url:`chrome-extension://${EXTENSION_ID}/popup.html`});
    const menuSid=await attach(menu.targetId);
    await waitFor(()=>evaluate(menuSid,"!!document.querySelector('a[href=\"actions.html\"]')"),'Actions menu');
    await evaluate(menuSid,"document.querySelector('a[href=\"actions.html\"]').click()");
    const catalog=await waitFor(async()=>(await cdp('Target.getTargets')).targetInfos.find(t=>t.type==='page'&&t.url===`chrome-extension://${EXTENSION_ID}/actions.html`),'catalog opened');
    const catalogSid=await attach(catalog.targetId);
    await waitFor(()=>evaluate(catalogSid,"document.querySelectorAll('#results .platform-card').length>=2 && !document.getElementById('loading-state').hidden && !document.getElementById('loading-spinner').hidden"),'cached catalog visible while refreshing',100);
    console.log('ADVANCE CACHE PASS: previous catalog rendered while loading, before live refresh finished.');

    try{await waitFor(()=>evaluate(catalogSid,"document.querySelectorAll('#results .platform-card').length>=2 && !document.getElementById('reload').disabled"),'grouped installed platforms',250)}
    catch(e){console.error('Advance state:',await evaluate(catalogSid,"({count:document.getElementById('count')?.textContent,status:document.getElementById('status')?.textContent,busy:document.getElementById('reload')?.disabled,rows:document.querySelectorAll('.action-row').length})"));throw e}
    const state=()=>evaluate(catalogSid,"document.querySelectorAll('#results .platform-card').length");
    const tag=value=>evaluate(catalogSid,`(()=>{const b=[...document.querySelectorAll('#tags button')].find(b=>b.dataset.tag===${JSON.stringify(value)});if(!b)throw Error('missing tag');b.click();return b.getAttribute('aria-pressed')})()`);
    const search=value=>evaluate(catalogSid,`(()=>{const e=document.getElementById('search');e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('input',{bubbles:true}))})()`);
    const openCard=platform=>evaluate(catalogSid,`document.querySelector(${JSON.stringify('[data-platform='+platform+'] .platform-head')}).click()`);
    const closeCard=()=>evaluate(catalogSid,"document.getElementById('close-platform-dialog').click()");
    const modalText=()=>evaluate(catalogSid,"document.getElementById('platform-dialog-actions').innerText");
    assert.ok(await state()>=2);
    // The floating loader must not occupy any layout space. A real
    // refresh should not move existing cards or search/filter controls.
    const layout=()=>evaluate(catalogSid,"JSON.stringify(['#search','#tags','#results'].map(q=>{const r=document.querySelector(q).getBoundingClientRect();return [r.x,r.y,r.width]}))");
    const settledLayout=await layout();
    await evaluate(catalogSid,"document.getElementById('reload').click()");
    await waitFor(()=>evaluate(catalogSid,"!document.getElementById('loading-state').hidden && document.getElementById('reload').disabled"),'loading indicator during refresh',100);
    assert.equal(await layout(),settledLayout,'loading must not move catalog');
    assert.equal(await evaluate(catalogSid,"getComputedStyle(document.getElementById('loading-state')).position"),'fixed');
    assert.equal(await evaluate(catalogSid,"getComputedStyle(document.getElementById('loading-state')).pointerEvents"),'none');
    await waitFor(()=>evaluate(catalogSid,"!document.getElementById('reload').disabled"),'stable layout refresh complete',250);
    assert.equal(await layout(),settledLayout,'settling must not move catalog');
    assert.equal(await evaluate(catalogSid,"document.getElementById('loading-state').getBoundingClientRect().height"),0);
    console.log('STABLE LOADING PASS: same search, tabs and grid geometry before, during and after refresh.');
    assert.deepEqual(await evaluate(catalogSid,"[...document.querySelectorAll('#tags button')].slice(0,3).map(e=>e.dataset.tag)"),['','Official','Local']);
    assert.equal(await evaluate(catalogSid,"!!document.querySelector('#tags [data-tag=Override]')"),false);
    assert.equal(await evaluate(catalogSid,"document.querySelectorAll('#results .action-row').length"),0);
    assert.equal(await tag('automation'),'true');
    assert.equal(await state(),1);
    await openCard('e2e-platform');
    assert.equal(await evaluate(catalogSid,"document.getElementById('platform-dialog').open"),true);
    assert.match(await modalText(),/Three credits/);
    assert.match(await modalText(),/Read the fixture page/);
    await evaluate(catalogSid,"document.querySelector('#platform-dialog .action-parameters').open=true");
    assert.match(await modalText(),/Optional search text/);
    assert.match(await modalText(),/max_chars: 120/);
    assert.ok(await evaluate(catalogSid,"[...document.querySelectorAll('#platform-dialog button')].some(b=>b.title.endsWith(' --help'))"));
    console.log('ACTION CONTRACT PASS: local manifest title, description, parameter bounds and help command rendered in real Chrome.');
    assert.match(await modalText(),/7 credits/);
    assert.ok(await evaluate(catalogSid,"[...document.querySelectorAll('#platform-dialog .card-tags')].every(e=>e.children.length<=3)"));
    await closeCard();
    assert.equal(await tag('browser'),'true');
    assert.equal(await state(),1);
    await search('seven');assert.equal(await state(),1);
    await search('not-a-real-platform');assert.equal(await state(),0);
    await search('');await tag('');
    assert.ok(await state()>=2);
    // Run the real official GitHub install when the public distribution is
    // available. A separate explicit local-only flag is used for offline
    // local-credit/UI regressions; never misreport it as official acceptance.
    if(process.env.WEBHELM_LOCAL_REGISTRY_ONLY!=='1'){
      await tag('Official');
      const packButton=p=>"[data-pack=webhelm-actions][data-registry=Official][data-pack-platform="+p+"]";
      const buttonText=p=>evaluate(catalogSid,`document.querySelector(${JSON.stringify(packButton(p))})?.textContent?.split(' ')[0]`);
      const clickPack=p=>evaluate(catalogSid,`document.querySelector(${JSON.stringify(packButton(p))}).click()`);
      const waitPack=async(p,label,why)=>waitFor(async()=>await buttonText(p)===label&&await evaluate(catalogSid,"!document.getElementById('reload').disabled"),why,600);
      try{await waitFor(()=>evaluate(catalogSid,"[...document.querySelectorAll('#results .platform-mark')].length===17 && [...document.querySelectorAll('#results .platform-mark')].every(e=>e.tagName==='IMG'&&e.complete&&e.naturalWidth>0&&e.src.startsWith(chrome.runtime.getURL('icons/platform-logos/')))"),'all 17 bundled official platform logos loaded',150);}catch(e){console.error("Official catalog/logo state:",await evaluate(catalogSid,"({status:document.getElementById('status').textContent,cardCount:document.querySelectorAll('.platform-card').length,logos:[...document.querySelectorAll('.platform-mark')].map(x=>({src:x.src,complete:x.complete,width:x.naturalWidth}))})"));throw e}
      assert.equal(await evaluate(catalogSid,"document.querySelector('[data-platform=capcut] .platform-mark').alt"),'');
      await tag('');
      assert.equal(await evaluate(catalogSid,"!!document.querySelector('[data-platform=e2e-platform] .platform-mark')"),false);
      await tag('Official');
      console.log('PLATFORM LOGOS PASS: 17 bundled site favicons loaded in real Chrome; custom unknown platforms have no icon.');
      const cardLayout=()=>evaluate(catalogSid,"[...document.querySelectorAll('#results .platform-card')].map(c=>({height:c.getBoundingClientRect().height,footer:c.getBoundingClientRect().bottom-c.querySelector('.platform-footer').getBoundingClientRect().bottom,labels:[...c.querySelectorAll('.platform-source')].map(x=>x.dataset.source),text:c.innerText}))");
      const cards=await cardLayout();
      assert.equal(new Set(cards.map(c=>c.height)).size,1,'all cards same height');
      assert.equal(new Set(cards.map(c=>c.footer)).size,1,'all card footers aligned');
      assert.ok(cards.every(c=>c.labels.includes('Official')));
      assert.ok(cards.every(c=>!/Available to install|Local customization|WebHelm Official Actions/.test(c.text)));
      assert.equal(await buttonText('capcut'),'Install');
      await clickPack('capcut');await waitPack('capcut','Remove','install only capcut');
      assert.equal(await buttonText('youtube'),'Install');
      assert.equal(await evaluate(catalogSid,"document.getElementById('platform-dialog').open"),false);
      assert.ok(fs.existsSync(path.join(env.WEBHELM_PACKS_HOME,'webhelm-actions','current','manifest.json')));
      await clickPack('youtube');await waitPack('youtube','Remove','enable youtube using existing verified download');
      // The official read-only YouTube inspector safely reports blocked/login
      // in a fresh unauthenticated profile. Never upload or publish content.
      const runInspect=()=>request({op:'platform-run',platform:'youtube',action:'inspect',auto_session:true,url:'https://studio.youtube.com/',config:{}});
      const official=await runInspect();assert.equal(official.result.ok,true);assert.ok(official.result.value.status);
      const custom=path.join(mockPlatforms,'youtube');
      fs.mkdirSync(path.join(custom,'actions'),{recursive:true});
      fs.writeFileSync(path.join(custom,'manifest.yaml'),'platform: youtube\nactions:\n  inspect: actions/custom.mjs\n  extra: actions/extra.mjs\n');
      fs.writeFileSync(path.join(custom,'actions','custom.mjs'),"export default async()=>({source:'local-override'})");
      fs.writeFileSync(path.join(custom,'actions','extra.mjs'),"export default async()=>({source:'local-extra'})");
      assert.equal((await runInspect()).result.value.source,'local-override');
      await tag('');await evaluate(catalogSid,"document.getElementById('reload').click()");
      await waitFor(()=>evaluate(catalogSid,"!document.getElementById('reload').disabled"),'override refresh finished',250);
      await openCard('youtube');assert.match(await modalText(),/Override/);await closeCard();
      assert.deepEqual(await evaluate(catalogSid,"[...document.querySelectorAll('[data-platform=youtube] .platform-source')].map(e=>e.dataset.source)"),['Official','Local']);
      const mixedCards=await cardLayout();assert.equal(new Set(mixedCards.map(c=>c.height)).size,1);
      console.log('CARD LAYOUT PASS: uniform card heights, aligned footers, compact source labels, no redundant availability/repository text.');

      assert.equal(await evaluate(catalogSid,"document.querySelectorAll('[data-platform=youtube]').length"),1);
      fs.writeFileSync(path.join(custom,'manifest.yaml'),'platform: youtube\nactions:\n  extra: actions/extra.mjs\n');
      const restored=await runInspect();assert.equal(restored.result.ok,true);assert.ok(restored.result.value.status);
      await evaluate(catalogSid,"document.getElementById('reload').click()");
      await waitFor(()=>evaluate(catalogSid,"!document.getElementById('reload').disabled"),'fallback refresh finished',250);
      await openCard('youtube');assert.match(await modalText(),/Official/);await closeCard();
      await waitFor(()=>evaluate(catalogSid,"!document.getElementById('reload').disabled"),'catalog refresh finished',250);
      await evaluate(catalogSid,"window.confirm=()=>true");
      await clickPack('youtube');await waitPack('youtube','Install','remove only youtube; local partial coverage');
      assert.equal(await buttonText('capcut'),'Remove');
      assert.ok(fs.existsSync(path.join(env.WEBHELM_PACKS_HOME,'webhelm-actions','current')));
      await openCard('youtube');assert.match(await modalText(),/Local/);await closeCard();
      await openCard('capcut');assert.match(await modalText(),/Official/);await closeCard();
      await clickPack('youtube');await waitPack('youtube','Remove','re-enable youtube without disturbing capcut');
      assert.equal(await buttonText('capcut'),'Remove');
      // Complete local checkout coverage: no misleading Install or destructive
      // Remove after the downloaded source is disabled. Test in Official tab
      // and after filtering by a local Action.
      const installedManifest=path.join(env.WEBHELM_PACKS_HOME,'webhelm-actions','current','platforms','youtube','manifest.yaml');
      const {parse}=await import('yaml');
      const officialNames=Object.keys(parse(fs.readFileSync(installedManifest,'utf8')).actions);
      const localManifest='platform: youtube\nactions:\n'+officialNames.map(n=>'  '+n+': actions/custom.mjs').join('\n')+'\n';
      fs.writeFileSync(path.join(custom,'manifest.yaml'),localManifest);
      await evaluate(catalogSid,"document.getElementById('reload').click()");
      await waitFor(()=>evaluate(catalogSid,"!document.getElementById('reload').disabled"),'full local coverage refresh',250);
      await clickPack('youtube');
      const localRemove="[data-registry=Local][data-pack-platform=youtube]";
      await waitFor(()=>evaluate(catalogSid,`!document.getElementById('reload').disabled && !document.querySelector(${JSON.stringify(packButton('youtube'))}) && !!document.querySelector(${JSON.stringify(localRemove)})`),'full local coverage; remove only downloaded source',600);
      await tag('Official');assert.equal(await buttonText('youtube'),undefined);
      assert.equal(await evaluate(catalogSid,`document.querySelector(${JSON.stringify(localRemove)}).textContent`),'Remove');
      assert.equal(await evaluate(catalogSid,"document.querySelector('[data-platform=youtube] .platform-heading p').textContent"),officialNames.length+' actions');
      assert.equal(fs.readFileSync(path.join(custom,'manifest.yaml'),'utf8'),localManifest);
      assert.equal((await runInspect()).result.value.source,'local-override');
      await tag('');await search('youtube');assert.equal(await buttonText('youtube'),undefined);await search('');
      await evaluate(catalogSid,`window.confirm=()=>false;document.querySelector(${JSON.stringify(localRemove)}).click()`);
      assert.ok(fs.existsSync(custom),'cancel preserves local folder');
      await evaluate(catalogSid,`window.confirm=()=>true;document.querySelector(${JSON.stringify(localRemove)}).click()`);
      await waitPack('youtube','Install','delete only local fixture folder');
      assert.equal(fs.existsSync(custom),false);assert.ok(fs.existsSync(installedManifest));
      assert.equal(await buttonText('capcut'),'Remove');
      console.log('LOCAL COVERAGE PASS: explicit local removal deletes only its fixture folder, leaves Official cache and other platforms intact.');
      console.log('OFFICIAL GITHUB PASS: actual download, read-only browser execution, local override, remove and verified reinstall.');
    }else console.log('LOCAL-ONLY REGRESSION: official download not tested.');
    await tag('Local');
    await evaluate(catalogSid,"window.confirm=()=>false;document.querySelector('[data-registry=Local][data-pack-platform=e2e-platform]').click()");
    assert.ok(fs.existsSync(mockPlatform));
    // The actual fixture is needed for later keep-alive tests; use a separate
    // temporary platform to exercise permanent deletion through the UI.
    const deleteFixture=path.join(mockPlatforms,'delete-fixture');
    fs.mkdirSync(path.join(deleteFixture,'actions'),{recursive:true});
    fs.writeFileSync(path.join(deleteFixture,'manifest.yaml'),'platform: delete-fixture\nactions:\n  inspect: actions/inspect.mjs\n');
    fs.writeFileSync(path.join(deleteFixture,'actions','inspect.mjs'),'export default async()=>true');
    await evaluate(catalogSid,"document.getElementById('reload').click()");
    await waitFor(()=>evaluate(catalogSid,"!document.getElementById('reload').disabled && !!document.querySelector('[data-registry=Local][data-pack-platform=delete-fixture]')"),'local removal fixture visible',250);
    await evaluate(catalogSid,"window.confirm=()=>true;document.querySelector('[data-registry=Local][data-pack-platform=delete-fixture]').click()");
    await waitFor(()=>evaluate(catalogSid,"!document.getElementById('reload').disabled && !document.querySelector('[data-platform=delete-fixture]')"),'local fixture removed',400);
    assert.equal(fs.existsSync(deleteFixture),false);assert.ok(fs.existsSync(mockPlatform));
    console.log('LOCAL REMOVE PASS: confirmation cancels deletion; confirmed removal deletes only selected local folder.');
    assert.equal(await evaluate(catalogSid,"!!document.querySelector('#tags [data-tag=Public]')"),false);assert.equal(await tag(''),'true');
    await evaluate(catalogSid,"for(const d of document.querySelectorAll('.platform-card details'))d.open=false");
    if(dir){const image=await cdp('Page.captureScreenshot',{format:'png'},catalogSid);fs.writeFileSync(path.join(dir,'marketplace-platform-cards.png'),Buffer.from(image.data,'base64'));}
    await cdp('Target.closeTarget',{targetId:catalog.targetId});await cdp('Target.closeTarget',{targetId:menu.targetId});
    console.log('MARKETPLACE PASS: toolbar entry, one card per platform, tag tabs, search, modal Action details and prices.');
    console.log('LOCAL CREDITS PASS: real Chrome and daemon, free/3/7/failed/insufficient, local '+initial+' -> '+(initial-10)+'; '+(paidFixture?'actual signed receipt via UI':'synthetic opening balance')+'; extension readback.');
  }else if(process.env.WEBHELM_PUBLIC_USER_ONLY==='1'){
    const cli=async(...args)=>{const {execFile}=await import('node:child_process');const {promisify}=await import('node:util');return (await promisify(execFile)(process.execPath,[path.join(testedRuntime,'bin/webhelm.mjs'),...args],{env,timeout:30000})).stdout.trim()};
    assert.equal(await cli('--version'),RUNTIME_VERSION);
    assert.match(await cli('pack','install','--help'),/exact public GitHub commit/);
    await request({op:'stop',session_id:first.session_id});
    const {listRegistryCatalog}=await import('../../runtime/registry-packs.mjs');
    const {packs}=await listRegistryCatalog({root:env.WEBHELM_PACKS_HOME});
    const pack=packs.find(p=>p.slug==='webhelm-actions');assert.ok(pack);
    const installed=JSON.parse(await cli('pack','install','--all'));
    assert.equal(installed.slug,pack.slug);assert.equal(installed.platforms,pack.platforms.length);
    assert.equal(JSON.parse(await cli('pack','install','--all')).alreadyInstalled,true);
    assert.match(await cli('platform','list'),/youtube/);
    assert.equal(fs.existsSync(path.join(env.WEBHELM_ACTIONS_HOME,'.git')),false);
    const result=JSON.parse(await cli('platform','run','youtube','inspect','--auto-session','--url','https://studio.youtube.com/'));
    assert.equal(result.result.ok,true);assert.ok(result.result.value.status);
    assert.equal((await request({op:'list'})).sessions.length,0);
    console.log('PUBLIC USER PASS: exact public GitHub commit, no GitHub login, real read-only browser Action, automatic Session release');
  }else if(process.env.WEBHELM_SPONSOR_ONLY==='1'){
    const sid=await attach(first.target_id),base='https://webhelm-commerce-v2-staging.lalalic-48f.workers.dev';
    const statsUrl=base+'/api/v3/apps/webhelm/stats',slotUrl=base+'/api/v2/slot',imageUrl='https://ad-fixture.example.test/banner.png',destination='https://example.com/';
    const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1WcAAAAASUVORK5CYII=';
    let hits=0,interceptionError,fixture=false,checkoutCalls=0;
    const checkoutUrl=base+"/api/v3/apps/webhelm/ads/checkout";
    const listener=event=>{
      const msg=JSON.parse(event.data);if(msg.method!=='Fetch.requestPaused'||msg.sessionId!==sid)return;
      const {requestId,request:r}=msg.params;
      const respond=(type,body)=>cdp('Fetch.fulfillRequest',{requestId,responseCode:200,responseHeaders:[{name:'Content-Type',value:type},{name:'Access-Control-Allow-Origin',value:'*'}],body},sid);
      try{
        if(r.url===checkoutUrl){checkoutCalls++;respond("application/json",Buffer.from(JSON.stringify({error:"test_no_checkout"})).toString("base64")).catch(e=>{interceptionError=e});return}
        if(r.url===statsUrl){
          assert.equal(r.method,'GET');assert.ok(!Object.keys(r.headers).some(k=>['cookie','authorization','referer'].includes(k.toLowerCase())));
          respond('application/json',Buffer.from(JSON.stringify({totalCalls:12345,totalUsers:87})).toString('base64')).catch(e=>{interceptionError=e});return
        }
        if(r.url===slotUrl.replace('/api/v2/slot','/api/v3/apps/webhelm/ads/catalog')){
          respond('application/json',Buffer.from(JSON.stringify({unitCents:2,minBudgetCents:500,maxBudgetCents:100000,billingEnabled:true,today:new Date().toISOString().slice(0,10)})).toString('base64')).catch(e=>{interceptionError=e});return
        }
        if(r.url===slotUrl){hits++;assert.ok(!Object.keys(r.headers).some(k=>['cookie','authorization','referer'].includes(k.toLowerCase())),'anonymous sponsor request');
          if(fixture){respond('application/json',Buffer.from(JSON.stringify({endsAt:new Date(Date.now()+3600000).toISOString(),sponsor:{imageUrl,destination}})).toString('base64')).catch(e=>{interceptionError=e});return}
        }
        if(r.url===imageUrl){assert.ok(!Object.keys(r.headers).some(k=>['cookie','authorization','referer'].includes(k.toLowerCase())),'anonymous creative');respond('image/png',png).catch(e=>{interceptionError=e});return}
      }catch(e){interceptionError=e}
      cdp('Fetch.continueRequest',{requestId},sid).catch(e=>{interceptionError=e});
    };
    ws.addEventListener('message',listener);
    await cdp('Fetch.enable',{patterns:[{urlPattern:checkoutUrl},{urlPattern:slotUrl},{urlPattern:imageUrl},{urlPattern:statsUrl},{urlPattern:slotUrl.replace('/api/v2/slot','/api/v3/apps/webhelm/ads/catalog')}]},sid);
    const stopped=await request({op:'stop',session_id:first.session_id});assert.equal(stopped.returned_to_idle,true);
    await cdp('Target.activateTarget',{targetId:first.target_id});
    await waitFor(()=>evaluate(sid,"document.title==='WebHelm · Idle' && !document.getElementById('sponsor-link')?.hidden && document.getElementById('sponsor-image').complete"),'visible placeholder image',150);
    await waitFor(()=>hits>0,'real anonymous staging slot request',100);
    await waitFor(()=>evaluate(sid,"!document.getElementById('global-stats').hidden && Number(document.getElementById('total-calls').textContent.replace(/[^0-9]/g,''))===12345 && document.getElementById('total-users').textContent==='87'"),'app-scoped public statistics fixture in Idle',150);
    console.log('STATS UI PASS: shared app endpoint, anonymous GET, formatted totals, real Chrome fixture.');
    assert.equal(await evaluate(sid,"!!document.getElementById('sponsor-title')||!!document.getElementById('sponsor-body')"),false);
    const dir=process.env.WEBHELM_USER_EVIDENCE_DIR;
    const save=async name=>{if(dir){fs.mkdirSync(dir,{recursive:true});const img=await cdp('Page.captureScreenshot',{format:'png'},sid);fs.writeFileSync(path.join(dir,name),Buffer.from(img.data,'base64'))}};
    await cdp('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false},sid);
    const geometry=()=>evaluate(sid,"JSON.stringify((()=>{const e=document.getElementById('sponsor-image'),r=e.getBoundingClientRect();return [r.x+r.width/2,r.width,getComputedStyle(e).objectFit,getComputedStyle(e).maxHeight]})())");
    const normalGeometry=await geometry();
    assert.equal(await evaluate(sid,"document.querySelectorAll('dialog').length"),0);
    assert.equal(await evaluate(sid,"document.getElementById('reserve-panel').hidden"),true);
    await save('idle-placeholder-image.png');
    const hover=await evaluate(sid,"(()=>{const r=document.getElementById('sponsor-area').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
    await cdp('Input.dispatchMouseEvent',{type:'mouseMoved',...hover},sid);
    await waitFor(()=>evaluate(sid,"Number(getComputedStyle(document.getElementById('upload-actions')).opacity)>.99"),'hover upload button',80);
    assert.equal(await geometry(),normalGeometry);
    assert.equal(await evaluate(sid,"getComputedStyle(document.getElementById('upload-actions')).position"),'absolute');
    const before=(await cdp('Target.getTargets')).targetInfos.filter(t=>t.type==='page').length;
    // Select a real file in the input without sending it to any remote service.
    await evaluate(sid,`(()=>{const file=new File([Uint8Array.from(atob(${JSON.stringify(png)}),c=>c.charCodeAt(0))],"test.png",{type:"image/png"});const dt=new DataTransfer();dt.items.add(file);const el=document.getElementById("image-file");el.files=dt.files;el.dispatchEvent(new Event("change"));})()`);
    await waitFor(()=>evaluate(sid,"!document.getElementById('reserve-panel').hidden && document.getElementById('sponsor-link').dataset.preview==='true' && document.getElementById('sponsor-image').naturalWidth>0 && document.getElementById('budget').textContent==='$10.00'"),'same-slot image preview and pricing',150);
    await cdp('Input.dispatchMouseEvent',{type:'mouseMoved',x:0,y:0},sid);
    assert.equal((await cdp('Target.getTargets')).targetInfos.filter(t=>t.type==='page').length,before);
    assert.equal(await geometry(),normalGeometry,'inline panel must not change actual image width or horizontal center');
    assert.equal(await evaluate(sid,"getComputedStyle(document.getElementById('reserve-panel')).position"),'fixed');
    assert.equal(await evaluate(sid,"(()=>{const p=document.getElementById('reserve-panel').getBoundingClientRect(),r=document.getElementById('sponsor-image').getBoundingClientRect();return p.left>=r.right && p.right<=innerWidth})()"),true);
    assert.equal(await evaluate(sid,"document.getElementById('pay').textContent.trim()"),'Top up');
    assert.equal(await evaluate(sid,"document.getElementById('pay').disabled"),true,'destination required');
    await evaluate(sid,`(()=>{const e=document.getElementById('destination');e.value=${JSON.stringify(destination)};e.dispatchEvent(new Event('input'))})()`);
    const setQuantity=(days,persons)=>evaluate(sid,`(()=>{const d=document.getElementById('days'),p=document.getElementById('persons');d.value=${days};p.value=${persons};p.dispatchEvent(new Event('input'));return [document.getElementById('budget').textContent,document.getElementById('pay').disabled]})()`);
    assert.deepEqual(await setQuantity(3,200),['$12.00',false]);
    assert.deepEqual(await setQuantity(1,100),['$2.00',true]);
    assert.deepEqual(await setQuantity(5,100),['$10.00',false]);
    const startValue=await evaluate(sid,"document.getElementById('start-day').value");
    const setStart=value=>evaluate(sid,`(()=>{const d=document.getElementById('start-day');d.value=${JSON.stringify(value)};d.dispatchEvent(new Event('input'));return document.getElementById('pay').disabled})()`);
    assert.equal(await setStart(new Date(Date.parse(startValue+'T00:00:00Z')+5*86400000).toISOString().slice(0,10)),false);
    assert.equal(await setStart('2000-01-01'),true);
    assert.equal(await setStart(startValue),false);
    console.log('INLINE EDITOR PASS: hover upload, original image element and geometry, fixed right panel, valid start and live budget.');
    await save('inline-ad-reservation.png');
    // PNG with large ancillary chunk; the exact 5 MiB limit remains intact.
    const setFileSize=async size=>evaluate(sid,`(()=>{const src=Uint8Array.from(atob(${JSON.stringify(png)}),c=>c.charCodeAt(0)),len=${size}-src.length-12,chunk=new Uint8Array(len+12),view=new DataView(chunk.buffer);view.setUint32(0,len);chunk.set([116,69,88,116,88,0],4);chunk.fill(65,10,chunk.length-4);let crc=0xffffffff;for(const b of chunk.subarray(4,-4)){crc^=b;for(let j=0;j<8;j++)crc=(crc>>>1)^(crc&1?0xedb88320:0)}view.setUint32(chunk.length-4,(crc^0xffffffff)>>>0);const file=new File([src.subarray(0,-12),chunk,src.subarray(-12)],"large.png",{type:"image/png"}),dt=new DataTransfer();dt.items.add(file);const el=document.getElementById("image-file");el.files=dt.files;el.dispatchEvent(new Event("change"));return file.size;})()`);
    const originalSrc=await evaluate(sid,"document.getElementById('sponsor-image').src");
    assert.equal(await setFileSize(5*1024*1024),5*1024*1024);
    await waitFor(()=>evaluate(sid,`document.getElementById('sponsor-image').src!==${JSON.stringify(originalSrc)} && document.getElementById('sponsor-image').complete && document.getElementById('sponsor-image').naturalWidth>0 && !document.getElementById('pay').disabled`),'5 MiB replacement',150);
    const validSrc=await evaluate(sid,"document.getElementById('sponsor-image').src");
    await setFileSize(5*1024*1024+1);
    await waitFor(()=>evaluate(sid,"document.getElementById('preview-status').textContent.includes('5 MB')"),'reject one byte over limit',150);
    assert.equal(await evaluate(sid,"document.getElementById('sponsor-image').src"),validSrc,'invalid replacement preserves valid draft');
    await evaluate(sid,`(()=>{document.getElementById("use-url").click();document.getElementById("image-url").value=${JSON.stringify(imageUrl)};document.getElementById("preview-url").click()})()`);
    await waitFor(()=>evaluate(sid,`document.getElementById('sponsor-image').src!==${JSON.stringify(validSrc)} && document.getElementById('sponsor-image').complete && document.getElementById('url-entry').hidden && !document.getElementById('pay').disabled`),'HTTPS image URL preview',100);
    await evaluate(sid,"document.getElementById('close-reserve').click()");
    await waitFor(()=>evaluate(sid,"document.getElementById('reserve-panel').hidden && document.getElementById('sponsor-link').dataset.preview==='false'"),'cancel restores placement',100);
    console.log('AD CREATIVE PASS: replacement and oversize handling, URL preview, cancel, no checkout sent.');
    fixture=true;await cdp('Page.reload',{},sid);
    await waitFor(()=>evaluate(sid,"document.getElementById('sponsor-link')?.dataset.empty==='false' && document.getElementById('sponsor-image').complete && document.getElementById('sponsor-image').naturalWidth>0"),'approved image creative fixture',150);
    assert.equal(await evaluate(sid,"document.getElementById('sponsor-link').href"),destination);
    assert.equal(await evaluate(sid,"document.getElementById('sponsor-link').target"),'');
    assert.match(await evaluate(sid,"document.getElementById('sponsor-image').src"),/^blob:/);
    await save('idle-image-sponsor-fixture.png');
    // Even an occupied paid placement can be previewed, without navigating to
    // the sponsor or transmitting the chosen local file.
    await evaluate(sid,`(()=>{const file=new File([Uint8Array.from(atob(${JSON.stringify(png)}),c=>c.charCodeAt(0))],"another.png",{type:"image/png"});const dt=new DataTransfer();dt.items.add(file);const el=document.getElementById("image-file");el.files=dt.files;el.dispatchEvent(new Event("change"));})()`);
    await waitFor(()=>evaluate(sid,"document.getElementById('sponsor-link').dataset.preview==='true' && !document.getElementById('reserve-panel').hidden"),'preview over active sponsor',100);
    await evaluate(sid,"document.getElementById('close-reserve').click()");
    await waitFor(()=>evaluate(sid,`document.getElementById('reserve-panel').hidden && document.getElementById('sponsor-link').href===${JSON.stringify(destination)}`),'restore active sponsor',150);
    console.log('OCCUPIED PLACEMENT PASS: user can upload any time and cancel restores advertiser link.');
    await cdp('Emulation.clearDeviceMetricsOverride',{},sid);
    // Use an owned temporary idle tab. A lease never displays a sponsor.
    const lease=await request({op:'start'});const leasedSid=await attach(lease.target_id);
    assert.equal(await evaluate(leasedSid,"!!document.getElementById('sponsor-link')&&!document.getElementById('sponsor-link').hidden"),false);
    await request({op:'stop',session_id:lease.session_id});
    await cdp('Fetch.disable',{},sid);ws.removeEventListener('message',listener);
    if(interceptionError)throw interceptionError;assert.equal(checkoutCalls,0);
    console.log('IMAGE SPONSOR PASS: real staging request, inline reservation, synthetic approved image in real Chrome, anonymous raster fetch, direct link, lease hidden.');
  }else{

  const helperProof=await request({op:'exec',session_id:first.session_id,
    code:"console.log(typeof cdp, typeof helpers.cdp, !!(await layout_diagnostics()).cssLayoutViewport, await policy_test())"});
  assert.equal(helperProof.ok,true,JSON.stringify(helperProof));
  assert.equal(helperProof.stdout,'undefined undefined true true');
  console.log('PRIVATE CDP PASS: default CDP absent, local diagnostics helper works, forbidden lifecycle command rejected');

  workerSid=await attach(worker.targetId);
  const badgeText=()=>evaluate(workerSid,'chrome.action.getBadgeText({})');
  assert.equal(await waitFor(async()=>await badgeText()==='1'?'1':null,'badge one Session'),'1');
  await waitFor(async()=>{
    const status=await rpc(workerSid,'workspace.control.status');
    return status.sessions?.some(session=>session.session_id===first.session_id && Number.isInteger(session.tabId))?true:null;
  },'daemon tab ownership snapshot');
  const liveGroup=(await rpc(workerSid,'workspace.list')).workspaces.find(w=>w.name==='WebHelm');
  // Model an abandoned daemon lease, not an unowned Chrome-created blank tab
  // (the extension deliberately ungroups unrelated blank tabs).
  const orphanLease=await rpc(workerSid,'workspace.acquireIdentity',{name:'WebHelm'});
  const orphanTab=await evaluate(workerSid,`chrome.tabs.update(${orphanLease.tabId},{url:'about:blank',active:false})`);
  const firstLease=await rpc(workerSid,'workspace.acquireIdentity',{name:'WebHelm'});
  await rpc(workerSid,'workspace.release',{name:'WebHelm',tabId:firstLease.tabId});
  const beforeRecovery=(await rpc(workerSid,'workspace.status',{name:'WebHelm'})).physicalTabs;
  await sleep(61_000);
  const recoveryLease=await rpc(workerSid,'workspace.acquireIdentity',{name:'WebHelm'});
  await rpc(workerSid,'workspace.release',{name:'WebHelm',tabId:recoveryLease.tabId});
  const recoveredOrphan=await evaluate(workerSid,`chrome.tabs.get(${orphanTab.id})`);
  assert.equal(recoveredOrphan.url,`chrome-extension://${EXTENSION_ID}/helm.html?workspace=WebHelm&role=idle`);
  assert.equal(recoveredOrphan.id,orphanTab.id,'orphan recovery navigates the original Chrome tab');
  assert.equal((await rpc(workerSid,'workspace.status',{name:'WebHelm'})).physicalTabs,beforeRecovery,
    'orphan recovery neither replaces nor adds a managed tab');
  const activeTarget=(await cdp('Target.getTargetInfo',{targetId:first.target_id})).targetInfo;
  assert.equal(activeTarget.targetId,first.target_id,'daemon-owned active Session tab was not recovered');
  console.log('ORPHAN RECOVERY PASS: same tab identity retained; daemon-owned Session excluded');
  let groups=await rpc(workerSid,'workspace.list');
  assert.ok(groups.workspaces.some(w=>w.name==='WebHelm'));
  assert.ok(!groups.workspaces.some(w=>w.name==='Harness'));
  const webhelmId=groups.workspaces.find(w=>w.name==='WebHelm').groupId;
  const order=await evaluate(workerSid,`chrome.tabs.query({}).then(tabs=>tabs.filter(tab=>tab.windowId===${pinned.windowId}).map(({id,index,pinned,groupId})=>({id,index,pinned,groupId})).sort((a,b)=>a.index-b.index))`);
  assert.equal(order[0].id,pinned.id,'pinned tab remains leftmost');
  assert.equal(order.find(tab=>tab.groupId===webhelmId)?.index,legacyIndex,
    'legacy migration preserves the actual Chrome tab group position');
  const ordinaryBefore=beforeMigration.find(tab=>tab.id===ordinary.id)?.index;
  const ordinaryAfter=order.find(tab=>tab.id===ordinary.id)?.index;
  assert.ok(Number.isInteger(ordinaryAfter),'unowned ordinary tab is not removed');
  assert.equal(Math.sign(ordinaryAfter-order.find(tab=>tab.groupId===webhelmId).index),
    Math.sign(ordinaryBefore-legacyIndex),'migration preserves ordinary tab relative to the group');
  console.log('GROUP MIGRATION ORDER PASS:',JSON.stringify(order.slice(0,4)));
  const preservedTargetId=first.target_id;
  const stopped=await request({op:'stop',session_id:first.session_id});
  assert.equal(stopped.returned_to_idle,true);
  assert.equal(stopped.returned_tabs,1);
  assert.equal(stopped.closed_tabs,0);
  const info=(await cdp('Target.getTargetInfo',{targetId:preservedTargetId})).targetInfo;
  assert.equal(info.targetId,preservedTargetId);
  assert.equal(info.url,`chrome-extension://${EXTENSION_ID}/helm.html?workspace=WebHelm&role=idle`);
  assert.equal(await waitFor(async()=>await badgeText()==='0'?'0':null,'badge zero Sessions'),'0');
  console.log('SESSION CLOSE PASS: original CDP tab retained at helm.html idle:',preservedTargetId);

  const preLease=await rpc(workerSid,'workspace.acquireIdentity',{name:'WebHelm'});
  assert.match(preLease.identityUrl,new RegExp('tabId='+preLease.tabId+'(?:&|$)'));
  assert.equal(preLease.idleUrl,`chrome-extension://${EXTENSION_ID}/helm.html?workspace=WebHelm&role=idle`);
  await rpc(workerSid,'workspace.release',{name:'WebHelm',tabId:preLease.tabId});

  await assert.rejects(request({op:'start',workspace:'VlogMusic'}),/does not exist|must provision/);
  const missing=(await rpc(workerSid,'workspace.list')).workspaces;
  assert.ok(!missing.some(w=>w.name==='VlogMusic'),'refused start did not create a Workspace');
  // An extension page used by a browser Session must not provision groups.
  const untrustedPage=(await cdp('Target.createTarget',{url:`chrome-extension://${EXTENSION_ID}/popup.html`})).targetId;
  const untrustedSid=await attach(untrustedPage);
  const untrusted=await waitFor(async()=>evaluate(untrustedSid,`chrome.runtime.sendMessage({method:'workspace.create',args:{name:'VlogMusic'}})`),'restricted extension management');
  assert.equal(untrusted.ok,false);
  assert.match(untrusted.error.message,/application daemon API/);
  await cdp('Target.closeTarget',{targetId:untrustedPage});
  const appCreated=await request({op:'workspace-create',name:'Custom',pool_size:8});
  assert.equal(appCreated.name,'Custom');
  const afterCreate=await evaluate(workerSid,`chrome.tabs.query({windowId:${pinned.windowId}}).then(tabs=>tabs.map(({id,index,groupId})=>({id,index,groupId})).sort((a,b)=>a.index-b.index))`);
  const leftmostUnpinned = afterCreate.find(tab => tab.id === pinned.id).index + 1;
  assert.equal(afterCreate[leftmostUnpinned].groupId,appCreated.groupId,'new custom group is leftmost after pinned tabs');
  assert.ok(afterCreate.find(tab=>tab.id===ordinary.id).index > leftmostUnpinned);
  console.log('NEW GROUP LEFTMOST PASS:',JSON.stringify(afterCreate.slice(0,4)));
  const maliciousPage=(await cdp('Target.createTarget',{url:`chrome-extension://${EXTENSION_ID}/helm.html`})).targetId;
  const maliciousSid=await attach(maliciousPage);
  await waitFor(async()=>evaluate(maliciousSid,"typeof chrome !== 'undefined' && !!chrome.runtime"),'extension page ready');
  for (const method of ['workspace.acquireIdentity','workspace.acquire','workspace.releaseAll','workspace.resize','workspace.configure']) {
    const denied=await evaluate(maliciousSid,`chrome.runtime.sendMessage({method:${JSON.stringify(method)},args:{name:'Custom',poolSize:16}})`);
    assert.equal(denied.ok,false,method+' cannot mutate application workspaces through an extension page');
    assert.match(denied.error.message,/application daemon API/);
  }
  await cdp('Target.closeTarget',{targetId:maliciousPage});

  const main=await request({op:'start',url:'data:text/html,%3Ctitle%3EWebHelm%20test%3C%2Ftitle%3E'});
  const custom=await request({op:'start',workspace:'Custom',url:'data:text/html,%3Ctitle%3ECustom%20test%3C%2Ftitle%3E'});
  assert.equal(main.workspace,'WebHelm');
  assert.equal(custom.workspace,'Custom');
  const runCli=(...args)=>spawnSync(process.execPath,[path.join(repo,'runtime/cli.mjs'),...args],{
    encoding:'utf8',env,timeout:12000,
  });
  const listed=runCli('session','list');
  assert.equal(listed.status,0,listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).sessions.map(s=>s.session_id),[main.session_id]);
  const denied=runCli('session','stop',custom.session_id);
  assert.equal(denied.status,1,'CLI may not stop an application-owned Session');
  assert.match(denied.stderr,/not owned by the WebHelm CLI workspace/);
  const helpers=await request({op:'exec',session_id:main.session_id,code:"console.log(typeof workspace_create,typeof workspace_resize,typeof workspace_delete)"});
  assert.equal(helpers.stdout,'undefined undefined undefined');
  assert.equal(await waitFor(async()=>await badgeText()==='2'?'2':null,'badge two Sessions'),'2');
  const popupTarget=(await cdp('Target.createTarget',{url:`chrome-extension://${EXTENSION_ID}/popup.html`})).targetId;
  const popupSid=await attach(popupTarget);
  const displayed=await waitFor(async()=>{
    const v=await evaluate(popupSid,`({
      text:document.body.innerText,
      daemon:document.querySelector('#daemon-status')?.textContent,
      shownVersion:document.querySelector('#extension-version')?.textContent,
      manifestVersion:chrome.runtime.getManifest().version,
      duplicateTitle:!!document.querySelector('header h1'),
      groups:[...document.querySelectorAll('.workspace-row')].map(row=>({
        label:row.querySelector('.workspace-title strong')?.textContent,
        stats:row.querySelector('.workspace-details')?.textContent,
        action:row.querySelector('.workspace-title button')?.getAttribute('aria-label'),
        iconOnly:!!row.querySelector('.workspace-title button svg')&&!row.querySelector('.workspace-title button')?.textContent,
      })),
      hasGlobalStop:!!document.querySelector('#clear'),
      hasTotals:!!document.querySelector('.stats'),
      queueHidden:document.querySelector('#queue-list')?.hidden,
      hasGeneralQueueHeading:!!document.querySelector('#queue-heading'),
      hasEmptyQueueText:document.body.innerText.includes('No queue entries'),
      height:document.body.scrollHeight,
    })`);
    return v?.daemon==='Online' && v.groups.length===2 && v.groups.every(group=>/1 session$/.test(group.stats))?v:null;
  },'two-group popup');
  assert.equal(displayed.shownVersion,`v${RUNTIME_VERSION}`,'popup must show the published Runtime version');
  assert.equal(displayed.manifestVersion,RUNTIME_VERSION,'Extension must match the published Runtime version');
  assert.equal(displayed.duplicateTitle,false,'the workspace name appears only in its own row');
  assert.equal(displayed.hasGlobalStop,false);
  assert.equal(displayed.hasTotals,false);
  assert.equal(displayed.queueHidden,true,'empty queue has no visible section');
  assert.equal(displayed.hasGeneralQueueHeading,false,'no redundant global Queue heading');
  assert.equal(displayed.hasEmptyQueueText,false,'no empty queue placeholder');
  assert.ok(displayed.groups.every(group=>group.action==='Clear sessions'&&group.iconOnly));
  assert.ok(displayed.groups.every(group=>/1 session$/.test(group.stats)));
  assert.ok(displayed.height<450,'popup remains compact with two active workspaces');
  console.log('COMPACT WORKSPACE UI',JSON.stringify({groups:displayed.groups,height:displayed.height}));
  // A hidden group is presentation-only: it remains a real Chrome group,
  // daemon Session owner and application API resource.
  const beforeHide = await rpc(workerSid,'workspace.status',{name:'Custom'});
  const hidden = await request({op:'workspace-configure',name:'Custom',show_in_menu:false});
  assert.equal(hidden.showInMenu,false);
  assert.equal(hidden.groupId,beforeHide.groupId);
  assert.deepEqual(hidden.leasedTabIds,beforeHide.leasedTabIds);
  assert.equal((await rpc(workerSid,'workspace.list')).workspaces.find(w=>w.name==='Custom').showInMenu,false);
  await waitFor(async()=>{
    const state=await rpc(workerSid,'workspace.control.status');
    return state.workspaces.length===1 && state.workspaces[0].name==='WebHelm' &&
      state.totalSessions===2 && state.sessions.some(s=>s.session_id===custom.session_id);
  },'Custom group hidden in popup yet session and capacity kept');
  await waitFor(async()=>evaluate(popupSid,`[...document.querySelectorAll('.workspace-title strong')].every(x=>x.textContent!=='Custom')`),
    'Custom hidden from extension menu');
  const redisplayed = await request({op:'workspace-configure',name:'Custom',show_in_menu:true});
  assert.equal(redisplayed.showInMenu,true);
  await waitFor(async()=>evaluate(popupSid,`[...document.querySelectorAll('.workspace-title strong')].some(x=>x.textContent==='Custom')`),
    'Custom restored in popup');
  const hiddenCreated = await request({op:'workspace-create',name:'QuietGroup',pool_size:2,show_in_menu:false});
  assert.equal(hiddenCreated.showInMenu,false);
  assert.equal((await rpc(workerSid,'workspace.list')).workspaces.find(w=>w.name==='QuietGroup').showInMenu,false);
  assert.equal((await rpc(workerSid,'workspace.control.status')).workspaces.some(w=>w.name==='QuietGroup'),false);
  await request({op:'workspace-delete',name:'QuietGroup'});
  console.log('WORKSPACE MENU VISIBILITY API PASS: Custom hidden/revealed with active Session; QuietGroup hidden at creation');

  // Keep Alive is attached to the site URL, not to a Session. The Session can
  // subsequently navigate away or stop without removing the registered site.
  const registeredOrigin='https://example.invalid';
  const firstSite=await request({op:'exec',session_id:main.session_id,
    code:"await goto_url('https://example.invalid/account?token=not-saved',{wait:false})"});
  assert.equal(firstSite.ok,true,JSON.stringify(firstSite));
  // A Custom-Workspace Session visiting the same HTTPS site must not expose
  // Keep Alive, and must be rejected by the Service Worker even if invoked
  // directly (UI hiding alone is insufficient).
  const customSite=await request({op:'exec',session_id:custom.session_id,
    code:"await goto_url('https://example.invalid/custom',{wait:false})"});
  assert.equal(customSite.ok,true,JSON.stringify(customSite));
  await waitFor(async()=>{
    const state=await rpc(workerSid,'workspace.control.status');
    return state.workspaces.find(w=>w.name==='Custom')?.sessions[0]?.tab_url?.startsWith('https://example.invalid');
  },'Custom Session HTTPS navigation');
  await assert.rejects(rpc(workerSid,'workspace.control.site.toggle',{sessionId:custom.session_id,enabled:true}),
    /only from a WebHelm Session/);
  await waitFor(async()=>evaluate(popupSid,`(()=>{const sections=[...document.querySelectorAll('.workspace-row')];const custom=sections.find(r=>r.querySelector('.workspace-title strong')?.textContent==='Custom');return custom && ![...custom.querySelectorAll('.session-row button')].some(b=>/Keep Alive/.test(b.getAttribute('aria-label')||''))})()`),
    'Custom workspace has no Keep Alive toggle');
  await waitFor(async()=>evaluate(popupSid,`[...document.querySelectorAll('.session-row button')].some(button=>button.getAttribute('aria-label')==='Enable Keep Alive for this site')`),
    'site Keep Alive button on leased tab');
  const siteSid=await attach(main.target_id);
  await waitFor(async()=>evaluate(siteSid,"document.readyState==='complete'"),'account document loaded');
  await evaluate(siteSid,"document.title='Keep Alive Test Account'");
  await cdp('Target.activateTarget',{targetId:main.target_id});
  await waitFor(async()=>evaluate(popupSid,"!document.getElementById('keepalive-add').hidden"),'active unregistered HTTPS tab shows plus');
  await evaluate(popupSid,"document.getElementById('keepalive-add').click()");
  const siteAdded=await waitFor(async()=>{
    const state=await rpc(workerSid,'workspace.control.status');
    return state.keptSites.find(site=>site.id===registeredOrigin);
  },'site registered');
  assert.equal(siteAdded.url,registeredOrigin+'/account');
  assert.equal(JSON.stringify(siteAdded).includes('not-saved'),false);
  assert.equal(siteAdded.title,'Keep Alive Test Account');
  assert.equal(await waitFor(async()=>evaluate(popupSid,"document.querySelector('.keepalive-row .tab-title')?.textContent==='Keep Alive Test Account'"),'document title shown in Extension popup'),true);
  assert.equal(await waitFor(async()=>evaluate(popupSid,"document.getElementById('keepalive-add').hidden"),'registered domain hides plus'),true);
  await evaluate(workerSid,`(async()=>{const key='webhelm.keepalive.sites.v1',data=await chrome.storage.local.get(key);const sites=data[key];delete sites.find(s=>s.id==='https://example.invalid').title;await chrome.storage.local.set({[key]:sites})})()`);
  await evaluate(siteSid,"document.title='Creator Studio Restored Title'");
  await waitFor(async()=>evaluate(workerSid,
    "chrome.storage.local.get('webhelm.keepalive.sites.v1').then(r=>r['webhelm.keepalive.sites.v1'].find(s=>s.id==='https://example.invalid')?.title==='Creator Studio Restored Title')"),
    'legacy site title is backfilled in Chrome local storage');
  await evaluate(siteSid,"document.title='Keep Alive Test Account'");
  await waitFor(async()=>evaluate(workerSid,
    "chrome.storage.local.get('webhelm.keepalive.sites.v1').then(r=>r['webhelm.keepalive.sites.v1'].find(s=>s.id==='https://example.invalid')?.title==='Keep Alive Test Account')"),
    'valid title changes are persisted');
  const loginRequired=await waitFor(async()=>{
    const state=await rpc(workerSid,'workspace.control.status');
    return state.keptSites.find(entry=>entry.id===registeredOrigin && entry.status==='failed' && entry.reason==='login_required') || null;
  },'platform heartbeat reports login required');
  assert.equal(loginRequired.platform,'e2e-platform');
  const compact=await waitFor(async()=>evaluate(popupSid,`(()=>{const row=document.querySelector('.keepalive-row'),dot=row?.querySelector('.keepalive-status'),label=row?.querySelector('.keepalive-name'),remove=row?.querySelector('.keepalive-remove[aria-label^="Remove "]');return dot?.dataset.status==='offline'&&label&&remove&&row.children.length===4?{rowHeight:row.getBoundingClientRect().height,dotColor:getComputedStyle(dot).backgroundColor,greenLabel:label.classList.contains('is-logged-in'),removeLabel:remove.getAttribute('aria-label'),text:row.innerText,children:row.children.length}:null})()`),
    'compact red login-required site row');
  assert.ok(compact.rowHeight <= 32,'one-line site row stays compact');
  assert.equal(compact.children,4,'paused row includes explicit resume control');
  assert.equal(loginRequired.paused,true);
  const resumeLabel=await evaluate(popupSid,"document.querySelector('.keepalive-row button[aria-label^=\"Resume heartbeat\"]')?.getAttribute('aria-label')");
  assert.match(resumeLabel,/Resume heartbeat/);
  assert.equal(compact.greenLabel,false);
  assert.equal(compact.dotColor,'rgb(174, 56, 73)');
  await waitFor(async()=>evaluate(workerSid,"chrome.action.getTitle({}).then(t=>t.includes('1 Keep Alive site offline'))"),'red toolbar offline indicator');
  assert.deepEqual(await evaluate(workerSid,'chrome.action.getBadgeBackgroundColor({})'),[174,56,73,255]);
  assert.match(compact.removeLabel,/Remove example.invalid/);
  assert.ok(!compact.text.includes('Login required'),'status is shown by color, not a second line');
  const markedAlive=await rpc(workerSid,'workspace.control.site.report',{
    id:siteAdded.id,revision:siteAdded.revision,status:'alive',platform:'e2e-platform'});
  assert.equal(markedAlive.ok,true);
  const green=await waitFor(async()=>evaluate(popupSid,`(()=>{const dot=document.querySelector('.keepalive-status'),label=document.querySelector('.keepalive-name');return dot?.dataset.status==='alive'&&label?.classList.contains('is-logged-in')?{color:getComputedStyle(dot).backgroundColor,title:label.title}:null})()`),
    'green logged-in site row');
  assert.notEqual(green.color,compact.dotColor);
  assert.match(green.title,/Logged in/);
  await waitFor(async()=>evaluate(workerSid,"chrome.action.getTitle({}).then(t=>!t.includes('Keep Alive site offline'))"),'toolbar recovers after heartbeat');
  console.log('COMPACT KEEP ALIVE UI PASS: one-line red/green status and accessible remove');
  await waitFor(async()=>(await request({op:'list'})).session_count===2,
    'temporary heartbeat Session released');
  console.log('PLATFORM HEARTBEAT PASS: optional Action returned login_required, temporary Session released');
  console.log('KEEP ALIVE SITE TOGGLE PASS: website registered without token or Session binding');
  // Real isolated Chrome: title resolution and tab activation use the leased tab,
  // not a generated session identifier. Do not touch signed-in Chrome tabs.
  const titlePage='data:text/html,%3Ctitle%3EReview%20Target%20Tab%3C%2Ftitle%3E';
  const navigation=await request({op:'exec',session_id:main.session_id,
    code:`console.log(await goto_url(${JSON.stringify(titlePage)}));`});
  assert.equal(navigation.ok,true,JSON.stringify(navigation));
  const tabTitle=await waitFor(async()=>evaluate(popupSid,
    `[...document.querySelectorAll('.tab-title')].some(button=>button.textContent==='Review Target Tab')`),
    'popup real tab title');
  assert.equal(tabTitle,true);
  // Legacy entry must retain the title after observing it once, even when
  // the original tab is no longer on the registered URL.
  const storedTitle=await evaluate(workerSid,`chrome.storage.local.get('webhelm.keepalive.sites.v1').then(r=>r['webhelm.keepalive.sites.v1'].find(s=>s.id==='https://example.invalid')?.title)`);
  assert.equal(storedTitle,'Keep Alive Test Account');
  assert.equal(await waitFor(async()=>evaluate(popupSid,
    "document.querySelector('.keepalive-row .keepalive-name')?.textContent==='Keep Alive Test Account'"),
    'saved site title survives tab navigation'),true);
  console.log('KEEP ALIVE TITLE PERSISTENCE PASS: title remains after tab navigates away');
  await evaluate(popupSid,`[...document.querySelectorAll('.tab-title')].find(button=>button.textContent==='Review Target Tab').click()`);
  const activated=await waitFor(async()=>{
    const tabs=await evaluate(workerSid,"chrome.tabs.query({active:true})");
    return tabs.some(tab=>tab.title==='Review Target Tab');
  },'Session tab activation');
  assert.equal(activated,true);
  console.log('SESSION TITLE ACTIVATION PASS');

  assert.equal((await request({op:'ping'})).queue_paused,true);
  const receipt=await request({op:'queue-enqueue',platform:'chatgpt',queue:'new-turn',config:{
    thread_id:'webhelm-e2e-title-test',message:'Review this draft\nprivate next line',idempotency_key:'webhelm-e2e-title-entry',mergeable:true,
  }});
  assert.equal(receipt.ok,true);
  const queueDisplayed=await waitFor(async()=>evaluate(popupSid,
    `(()=>{const title=document.querySelector('.queue-title'),detail=document.querySelector('.queue-meta'),remove=document.querySelector('.queue-remove');return {
      title:title?.textContent,heading:document.querySelector('.queue-platform-title')?.textContent,
      remove:remove?.textContent,removeLabel:remove?.getAttribute('aria-label'),
      titleSize:title?parseFloat(getComputedStyle(title).fontSize):null,
      detailSize:detail?parseFloat(getComputedStyle(detail).fontSize):null,
      removeWidth:remove?.getBoundingClientRect().width,
      queueVisible:!document.querySelector('#queue-list')?.hidden,
      threadId:document.querySelector('.queue-thread-link')?.textContent,
      threadHref:document.querySelector('.queue-thread-link')?.getAttribute('href'),
      titleTag:title?.tagName,
      titleWeight:title?getComputedStyle(title).fontWeight:null,
    }})()`)
    .then(row=>row.title==='Review this draft'&&row.remove==='×'?row:null), 'compact queue row with icon button');
  assert.equal(queueDisplayed.heading,'chatgpt Queue');
  assert.equal(queueDisplayed.threadId,'webhelm-e2e-title-test');
  assert.match(queueDisplayed.threadHref,/^https:\/\/chatgpt.com\/c\/webhelm-e2e-title-test$/);
  assert.equal(queueDisplayed.titleTag,'SPAN','request title is plain text, not a link or button');
  assert.equal(queueDisplayed.titleWeight,'400','request title is not bold');
  assert.equal(queueDisplayed.queueVisible,true);
  assert.match(queueDisplayed.removeLabel,/Cancel Review this draft/);
  assert.ok(queueDisplayed.titleSize<=10,'queue title smaller than workspace session title');
  assert.ok(queueDisplayed.detailSize<=9,'queue state text stays compact');
  assert.ok(queueDisplayed.removeWidth<=22,'remove uses a compact icon button');
  // A large real durable backlog must be compact by thread rather than
  // obscuring the Keep Alive sites or encouraging bulk cancellation.
  for(let i=0;i<12;i++) {
    const queued=await request({op:'queue-enqueue',platform:'chatgpt',queue:'new-turn',config:{
      thread_id:'webhelm-e2e-same-thread-backlog',message:`Pending turn ${i}`,
      idempotency_key:`webhelm-e2e-pending-${i}`,
    }});
    assert.equal(queued.ok,true);
  }
  const grouped=await waitFor(async()=>evaluate(popupSid,`(()=>({
    rows:document.querySelectorAll('.queue-row').length,
    threadIds:[...document.querySelectorAll('.queue-thread-link')].map(n=>n.textContent),
    kept:document.querySelectorAll('.keepalive-row').length,
    hasToggle:!!document.querySelector('#queue-toggle'),
    entries:[...document.querySelectorAll('.queue-row')].map(n=>({
      title:n.querySelector('.queue-title')?.textContent,
      meta:n.querySelector('.queue-meta')?.textContent,
    })),
  }))()`).then(x=>x.rows===13?x:null),'13 messages grouped under two thread IDs');
  assert.deepEqual(grouped.threadIds,['webhelm-e2e-title-test','webhelm-e2e-same-thread-backlog']);
  assert.equal(grouped.kept,1);
  assert.equal(grouped.hasToggle,false);
  assert.equal(grouped.entries[0].title,'Review this draft');
  for(let i=0;i<12;i++){
    assert.equal(grouped.entries[i+1].title,'Pending turn '+i);
    assert.match(grouped.entries[i+1].meta,/^[(][0-9]+[smhd]\/0[)]$/);
  }
  console.log('QUEUE THREAD GROUP PASS: 2 thread IDs, 13 individually visible messages');
  const frozen=await evaluate(popupSid,'document.querySelector(".queue-row .queue-meta").textContent');
  await new Promise(resolve=>setTimeout(resolve,1250));
  assert.equal(await evaluate(popupSid,'document.querySelector(".queue-row .queue-meta").textContent'),
    frozen,'elapsed time is static while popup remains open');
  await evaluate(popupSid,'globalThis.__queueThreadNode=document.querySelector(".queue-thread-link")');
  await mouseClick(popupSid,'.queue-thread-link');
  assert.equal(await evaluate(popupSid,'document.querySelector(".queue-thread-link")===globalThis.__queueThreadNode'),true,
    'the popup retains the thread link node across refresh');
  const opened=await waitFor(async()=>{
    const tabs=await evaluate(workerSid,'chrome.tabs.query({})');
    return tabs.some(tab=>tab.url?.startsWith('https://chatgpt.com/c/webhelm-e2e-title-test'));
  },'thread ID link opens thread');
  assert.equal(opened,true);
  await mouseClick(popupSid,'.queue-thread-link');
  const focusedQueueTabs=await waitFor(async()=>{const tabs=await evaluate(workerSid,"chrome.tabs.query({}).then(tabs=>tabs.filter(tab=>tab.url?.startsWith('https://chatgpt.com/c/webhelm-e2e-title-test')).map(tab=>({id:tab.id,active:tab.active})))");return tabs.length===1&&tabs[0].active?tabs:null},"existing queue destination focused");
  assert.equal(focusedQueueTabs.length,1,'repeated title click focuses the existing destination instead of opening a duplicate');
  assert.equal(focusedQueueTabs[0].active,true);
  await mouseClick(popupSid,'.queue-row button:last-child');
  await waitFor(async()=>{
    const queue=await request({op:'queue-list'});
    return !queue.items.some(item=>item.id===receipt.queue_id);
  },'queue item removal');
  await waitFor(async()=>{
    const status=await rpc(workerSid,'workspace.control.status');
    return status.lastResult?.queue_id===receipt.queue_id && status.lastResult.ok;
  },'queue removal acknowledgement from daemon');
  await waitFor(async()=>{
    const msg=await evaluate(popupSid,"document.querySelector('#message').textContent");
    return !msg.includes('Waiting for WebHelm daemon')?true:null;
  },'popup status refresh');
  assert.doesNotMatch(await evaluate(popupSid,"document.querySelector('#message').textContent"),/Queue entry removed/);
  console.log('QUEUE COMPACT STATIC TIME / THREAD LINK / SILENT REMOVE PASS');
  await waitFor(async()=>evaluate(popupSid,"[...document.querySelectorAll('.workspace-title button')].every(button=>!button.disabled)"),'popup operations ready');

  await evaluate(popupSid,`[...document.querySelectorAll('.workspace-title button')].find(button=>button.parentElement.innerText.includes('Custom')).click()`);
  const chosen=await evaluate(popupSid,`document.querySelector('#confirm-text').textContent`);
  assert.match(chosen,/Custom/);
  await evaluate(popupSid,`document.querySelector('#cancel').click()`);
  assert.equal((await request({op:'list'})).sessions.length,2,'cancel does not stop sessions');
  await evaluate(popupSid,`[...document.querySelectorAll('.workspace-title button')].find(button=>button.parentElement.innerText.includes('Custom')).click()`);
  await evaluate(popupSid,`document.querySelector('#confirm').click()`);
  const after=await waitFor(async()=>(await request({op:'list'})).sessions, 'group stop').then(async()=>
    waitFor(async()=>{const r=await request({op:'list'});return r.sessions.length===1?r:null;},'Custom stop'));
  assert.equal(after.sessions[0].session_id,main.session_id);
  assert.equal(await waitFor(async()=>await badgeText()==='1'?'1':null,'badge one remaining Session'),'1');
  const stillMain=(await cdp('Target.getTargetInfo',{targetId:main.target_id})).targetInfo;
  assert.equal(stillMain.targetId,main.target_id);
  const customIdle=(await cdp('Target.getTargetInfo',{targetId:custom.target_id})).targetInfo;
  assert.equal(customIdle.url,`chrome-extension://${EXTENSION_ID}/helm.html?workspace=Custom&role=idle`);
  console.log('GROUP CLEAN PASS: Custom session stopped; WebHelm session preserved');

  const status=await waitFor(async()=>{
    const v=await evaluate(popupSid,`document.querySelector('#message').textContent`);
    return v.includes('stopped 1')?v:null;
  },'UI status');
  console.log('POPUP RESULT:',status);
  const stopMain=await request({op:'stop',session_id:main.session_id});
  assert.equal(stopMain.returned_to_idle,true);
  assert.equal(await waitFor(async()=>await badgeText()==='0'?'0':null,'badge final zero'),'0');
  assert.equal((await rpc(workerSid,'workspace.control.status')).keptSites.length,1,
    'Keep Alive site persists after its original browser Session stops');
  await evaluate(popupSid,"document.querySelector('.keepalive-row .tab-title').click()");
  await waitFor(async()=>{
    const tabs=await evaluate(workerSid,'chrome.tabs.query({})');
    return tabs.some(tab=>tab.url?.startsWith('https://example.invalid'));
  },'saved site reopened for manual login');
  await evaluate(popupSid,"document.querySelector('.keepalive-row button:last-child').click()");
  await waitFor(async()=>{
    const state=await rpc(workerSid,'workspace.control.status');
    return !state.keptSites.length;
  },'Keep Alive site removed');
  console.log('KEEP ALIVE RESTORE PASS: saved site survives Session stop, opens for login, and removes cleanly');
  const buttonsDisabled=await waitFor(async()=>await evaluate(popupSid,`[...document.querySelectorAll('.workspace-title button')].length>0 && [...document.querySelectorAll('.workspace-title button')].every(button=>button.disabled)`)?true:null,'disabled clear-session buttons at zero');
  assert.equal(buttonsDisabled,true);
  console.log('BADGE PASS: 1 → 0 → 2 → 1 → 0 across real daemon sessions');
  const appOwned=await request({op:'start',workspace:'Custom'});
  const cliOwned=await request({op:'start',workspace:'WebHelm'});
  const stoppedByCli=runCli('session','stop','--all');
  assert.equal(stoppedByCli.status,0,stoppedByCli.stderr);
  const remaining=(await request({op:'list'})).sessions;
  assert.deepEqual(remaining.map(s=>s.session_id),[appOwned.session_id]);
  assert.ok(!remaining.some(s=>s.session_id===cliOwned.session_id));
  await request({op:'stop',session_id:appOwned.session_id});
  console.log('CLI SCOPE PASS: CLI stop --all stops WebHelm, leaves app-owned Custom intact');
  console.log('E2E PASS');
  }
} finally {
  ws?.close();
  async function stopOwned(child){
    if(!child || child.exitCode!==null || child.signalCode!==null)return;
    child.kill('SIGTERM');
    for(let i=0;i<40 && child.exitCode===null && child.signalCode===null;i++)await sleep(100);
    if(child.exitCode===null && child.signalCode===null){
      child.kill('SIGKILL');
      for(let i=0;i<40 && child.exitCode===null && child.signalCode===null;i++)await sleep(100);
    }
    if(child.exitCode===null && child.signalCode===null)throw Error('Owned test process did not exit');
  }
  await stopOwned(daemon);
  await stopOwned(chrome);
  for(const item of pending.values())item.reject(Error('test closed'));
  fs.closeSync(browserLog);fs.closeSync(daemonLog);
  const log=fs.readFileSync(path.join(root,'daemon.log'),'utf8');
  if(log.includes('WebHelm extension control sync failed'))console.log('DAEMON WARNINGS:',log.slice(-2000));
  fs.rmSync(root,{recursive:true,force:true,maxRetries:20,retryDelay:200});
}
