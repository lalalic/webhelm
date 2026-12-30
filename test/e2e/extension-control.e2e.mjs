import {runWorkerScenario} from './extension-worker-scenario.mjs';
import {runLocaleScenario} from './extension-locale-scenario.mjs';
import {runCreditsScenario} from './extension-credits-scenario.mjs';
import {runPublicScenario} from './extension-public-scenario.mjs';
import {runSponsorScenario} from './extension-sponsor-scenario.mjs';
import {runWorkspaceScenario} from './extension-workspace-scenario.mjs';
import {runWorkflowsScenario} from './extension-workflows-scenario.mjs';
import {runDesignQuickScenario} from './extension-design-quick-scenario.mjs';
import {runVaultScenario} from './extension-vault-scenario.mjs';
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
  WEBHELM_QUEUE_PAUSED:'1',WEBHELM_VAULT_KEYSTORE:'file',
  WEBHELM_PLATFORM_DIR:mockPlatforms,WEBHELM_PACKS_HOME:path.join(root,'registry'),WEBHELM_SITE_HEARTBEAT_POLL_MS:'1000'};
if(process.env.WEBHELM_WORKER_ONLY==='1'){
  env.WEBHELM_PLATFORM_TIMEOUT_MS='3000';
  env.WEBHELM_SESSION_EXEC_TIMEOUT_MS='1500';
}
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
  if(process.env.WEBHELM_WORKER_ONLY==='1'){
    await runWorkerScenario({first,mockPlatform,request});
  }else if(process.env.WEBHELM_I18N_ONLY==='1'){
    await runLocaleScenario({attach, cdp, evaluate, first, locale, request, waitFor});
  }else if(process.env.WEBHELM_LOCAL_CREDITS_ONLY==='1'){
    await runCreditsScenario({attach, cdp, env, evaluate, first, mockPlatform, mockPlatforms, request, waitFor});
  }else if(process.env.WEBHELM_PUBLIC_USER_ONLY==='1'){
    await runPublicScenario({RUNTIME_VERSION, env, first, request, testedRuntime});
  }else if(process.env.WEBHELM_WORKFLOWS_ONLY==='1'){
    await runWorkflowsScenario({attach, cdp, env, evaluate, first, request, rpc, testedRuntime, waitFor, worker, ws});
  }else if(process.env.WEBHELM_VAULT_ONLY==='1'){
    await runVaultScenario({attach, cdp, env, evaluate, first, request, testedRuntime, waitFor, worker, ws});
  }else if(process.env.WEBHELM_DESIGN_QUICK_ONLY==='1'){
    await runDesignQuickScenario({attach, cdp, evaluate, first, request, rpc, waitFor, worker});
  }else if(process.env.WEBHELM_SPONSOR_ONLY==='1'){
    await runSponsorScenario({attach, cdp, evaluate, first, request, waitFor, ws});
  }else{
    await runWorkspaceScenario({RUNTIME_VERSION, attach, beforeMigration, cdp, env, evaluate, first, legacyIndex, mouseClick, ordinary, pinned, repo, request, rpc, waitFor, worker, workerSid});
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
