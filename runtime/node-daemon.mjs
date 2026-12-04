#!/usr/bin/env node
import net from 'node:net';
import {startLocalFileServer} from './local-file-server.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { invokePlatformAction, listActionCatalog, resolveAction, resolveAutomaticAction, validateConfig, localPlatformCatalog, removeLocalPlatform } from './platforms.mjs';
import {localCredits,actionSucceeded} from './local-credits.mjs';
import {installationStats,STATS_INTERVAL_MS} from './installation-stats.mjs';
import {listRegistryCatalog,installMarketplacePack,installOfficialPlatform,removeRegistryPack,installedRegistryCatalog} from './registry-packs.mjs';
import {createOfficialActionsUpdater} from './official-auto-update.mjs';
import {listPublicCatalog,installPublicPack,removePublicPack,installedPublicCatalog} from './public-packs.mjs';
import { validateExtensionCommand, diagnosticEvent, loadUserHelpers } from './user-helpers.mjs';
import { observeJsonResponse, responseOptions } from './network-response.mjs';
import { createWebMCPNamespace, listWebMCPTools, webmcpListOptions, readWebMCPTool, webmcpReadOptions } from './webmcp.mjs';
import {createSiteKeepaliveScheduler,heartbeatPageTitle} from './site-keepalive.mjs';
import { PlatformQueueRegistry } from './queue-registry.mjs';
import { idleUrlFromIdentity, sameIdleUrl, staleSession, withinDeadline, SessionDeadlineError, endedDesignSessions } from './session-lifecycle.mjs';
import { stopMatchingSessions } from './session-control.mjs';
import { ensureManagedChrome } from './chrome.mjs';
import { ensureExtensionLoaded } from './extension-manager.mjs';
import { createManagedChromeGuard } from './managed-chrome-guard.mjs';
import { PROFILE_DIR, RUNTIME_DIR, LOCAL_ROOT, assertProfileConsistency } from './config-paths.mjs';
import { DemoCapture, requireMediaCommands } from './demo-capture.mjs';
import { DemoEngine } from './demo-engine.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_VERSION=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
const HOME = os.homedir();
export { PROFILE_DIR };
const DEFAULT_RUNTIME = RUNTIME_DIR;
const RUNTIME = process.env.WEBHELM_RUNTIME_DIR || DEFAULT_RUNTIME;
const SOCKET = process.env.WEBHELM_SOCKET || path.join(RUNTIME, 'session-node.sock');
const LOCK = process.env.WEBHELM_LOCK || path.join(RUNTIME, 'session-node.lock');
const sessions = new Map();
const targets = new Map();
// Pending Session creation is not yet in `sessions`, but its tab must already
// be reserved before the workspace lease mutex is released.
const pendingLeaseTabIds = new Set();
function ownedLeaseTabIds() {
  return [...new Set([...pendingLeaseTabIds,
    ...[...sessions.values()].flatMap(session => [...session.leasedTabs.values()])])];
}
const pending = new Map();
let socket, nextId = 1, browserWs, connected = false, reconnecting = false, shuttingDown = false;
let queueRegistry, queueRegistryInit, managedChrome;
let upgradePending=false, upgradeTimeout=null, activeRequests=0, pendingSessionStarts=0;
let actionsActivating=false;
function releaseUpgrade() {
  clearTimeout(upgradeTimeout); upgradeTimeout=null;
  if(!upgradePending)return;
  upgradePending=false;
  if(queueRegistry && process.env.WEBHELM_QUEUE_PAUSED!=='1')queueRegistry.setPaused(false);
}
async function prepareUpgrade() {
  if(upgradePending||actionsActivating)return {ok:true,deferred:true,reason:'already_preparing'};
  // The test and gate run within one event-loop turn, before any awaited work.
  if(activeRequests!==1 || sessions.size || pendingSessionStarts || pendingLeaseTabIds.size ||
      controlPollActive || (queueRegistry?.activeCount()||0))
    return {ok:true,deferred:true,reason:'daemon_busy',session_count:sessions.size};
  upgradePending=true;
  if(queueRegistry)await queueRegistry.stopScheduler(); // No worker may cross this gate.
  upgradeTimeout=setTimeout(releaseUpgrade,60000);
  upgradeTimeout.unref?.();
  return {ok:true,ready:true,pid:process.pid,version:PACKAGE_VERSION};
}

let connectingBrowser=null;
const delay = ms => new Promise(r => setTimeout(r, ms));

class Mutex { constructor(){this.tail=Promise.resolve()} async run(fn){let release;const gate=new Promise(r=>release=r);const prev=this.tail;this.tail=prev.then(()=>gate);await prev;try{return await fn()}finally{release()}} }
class Cdp {
  constructor(url){this.url=url;this.events=new Map();this.closed=false;}
  async connect(){
    if (this.ws && this.ws.readyState===WebSocket.OPEN) return;
    const ws=new WebSocket(this.url); this.ws=ws;
    await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
    this.closed=false;
    ws.addEventListener('message',e=>{let m;try{m=JSON.parse(e.data)}catch{return} if(m.id){const p=pending.get(m.id);if(p){pending.delete(m.id);m.error?p.reject(new Error(m.error.message||'CDP error')):p.resolve(m.result||{})}}else if(m.method){for(const fn of this.events.get(m.method)||[])fn(m.params||{},m.sessionId)}});
    ws.addEventListener('close',()=>{this.closed=true;connected=false;for(const [id,item] of pending){pending.delete(id);item.reject(Error('CDP WebSocket disconnected'));}});
  }
  on(method,fn){if(!this.events.has(method))this.events.set(method,new Set());this.events.get(method).add(fn);return()=>this.events.get(method)?.delete(fn)}
  async send(method,params={},sessionId){await this.connect();const id=nextId++;return new Promise((resolve,reject)=>{const timeout=method==='Runtime.evaluate'||method==='Page.captureScreenshot'?60000:15000;const timer=setTimeout(()=>{pending.delete(id);reject(new Error(`CDP timeout after ${timeout}ms: ${method}`))},timeout);pending.set(id,{sessionId,resolve:v=>{clearTimeout(timer);resolve(v)},reject:e=>{clearTimeout(timer);reject(e)}});this.ws.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}))})}
}
// Extension workspace acquisition is not atomic across concurrent RPC calls.
// Serialize only the short lease transaction, not browser Session operations.
const leaseMutexes=new Map();
function leaseMutex(workspace) {
  if(!leaseMutexes.has(workspace))leaseMutexes.set(workspace,new Mutex());
  return leaseMutexes.get(workspace);
}
async function acquireIdentityLease(session) {
  return leaseMutex(session.workspace).run(async()=>{
    await reconcileWorkspaceSessions(session.workspace);
    const lease=await extensionCall(session,'workspace.acquireIdentity',{
      name:session.workspace,excludedTabIds:ownedLeaseTabIds(),
    });
    const targetId=await targetForUrl(lease.identityUrl);
    if(!targetId){
      await extensionCall(session,'workspace.release',{name:session.workspace,tabId:lease.tabId}).catch(()=>{});
      throw Error('Workspace extension leased a tab without a matching CDP target');
    }
    if(targets.has(targetId)){
      // Do not navigate/release a tab still owned by another Session.
      throw Error('Workspace extension returned a target already owned by another Session');
    }
    lease.idleUrl ||= idleUrlFromIdentity(lease.identityUrl);
    pendingLeaseTabIds.add(lease.tabId);
    return {lease,targetId};
  });
}

async function connectBrowser() {
  // Never expose a CDP connection before Extension initialization finishes.
  if(connectingBrowser)return connectingBrowser;
  if(browserWs && !browserWs.closed)return browserWs;
  connectingBrowser=(async()=>{
    managedChrome=await ensureManagedChrome();
    const endpoint=managedChrome.endpoint;
    let version;
    try{version=await (await fetch(`${endpoint}/json/version`)).json();}
    catch{throw Error(`Managed Chrome CDP unavailable at ${endpoint}`);}
    const browser=new Cdp(version.webSocketDebuggerUrl);
    await browser.connect();
    browserWs=browser;
    debuggerSession=null;
    browser.on('Target.targetCreated',info=>adoptPopup(info.targetInfo));
    browser.on('Target.targetInfoChanged',info=>adoptPopup(info.targetInfo));
    browser.on('Target.targetDestroyed',({targetId})=>{
      if(debuggerSession?.targetId===targetId)debuggerSession=null;
      targets.delete(targetId);
      for(const s of sessions.values())if(s.targets.has(targetId)){
        const ownerSid=s.attachments.get(targetId);
        for(const [id,item] of pending)if(item.sessionId===ownerSid){
          pending.delete(id);
          item.reject(Error(`CDP target closed: ${targetId}. Verify external side effects before retrying.`));
        }
        s.targets.delete(targetId);
        s.attachments.delete(targetId);
        for(const dispose of s.eventDisposers.get(targetId)||[])dispose();
        s.eventDisposers.delete(targetId);
        if(s.targetId===targetId)s.targetId=s.targets.values().next().value;
      }
    });
    await browser.send('Target.setDiscoverTargets',{discover:true});
    try{await ensureExtensionLoaded(browser,{skip:process.env.WEBHELM_NO_PROFILE_EXTENSION_PROBE==='1',allowUpdate:sessions.size===0});}
    catch(error){browserWs=null;browser.ws?.close();throw error;}
    connected=true;
    if(!reconnecting){
      reconnecting=true;
      try{
        const {targetInfos=[]}=await browser.send('Target.getTargets');
        const available=new Set(targetInfos.filter(t=>t.type==='page').map(t=>t.targetId));
        for(const session of sessions.values())for(const id of [...session.targets]){
          if(available.has(id)){
            try{await attach(session,id,browser);}catch{session.attachments.delete(id);}
          }else {session.targets.delete(id);session.attachments.delete(id);}
        }
      }finally{reconnecting=false;}
    }
    return browser;
  })();
  try{return await connectingBrowser;}
  finally{connectingBrowser=null;}
}

// The daemon owns both the managed Chrome process and the default WebHelm
// group. Chrome auto-updates can terminate the browser while the Node daemon
// survives; an RPC-only health check cannot recover that loss.
const defaultWorkspaceMutex=new Mutex();
async function defaultWorkspaceName() {
  if (process.env.WEBHELM_NO_PROFILE_EXTENSION_PROBE === '1') return 'WebHelm';
  return defaultWorkspaceMutex.run(async()=>{
    const activeLegacySessions=[...sessions.values()].filter(s=>s.workspace==='Harness').length;
    const result=await extensionCall(null,'workspace.migrateDefault',{activeLegacySessions});
    return result.name;
  });
}
async function guardManagedChrome(){
  if(shuttingDown || process.env.WEBHELM_CDP_URL || process.env.WEBHELM_NO_PROFILE_EXTENSION_PROBE==='1')
    return {skipped:true};
  const actual=await ensureManagedChrome();
  if(!browserWs || browserWs.closed || managedChrome?.pid!==actual.pid || managedChrome?.endpoint!==actual.endpoint){
    const old=browserWs;
    browserWs=null;connected=false;debuggerSession=null;
    if(old && !old.closed)old.ws?.close();
    await connectBrowser();
  }
  managedChrome=actual;
  // Session leasing also creates missing workspaces. Serialize this short
  // identity transaction with session start so one group is created, not two.
  const name=await defaultWorkspaceName();
  const state=await leaseMutex(name).run(async()=>{
    let current;
    try {current=await extensionCall(null,'workspace.status',{name});}
    catch(error){
      if(sessions.size)throw error; // Never hot reload an Extension used by active Sessions.
      const browser=await connectBrowser();
      await ensureExtensionLoaded(browser);
      current=await extensionCall(null,'workspace.status',{name});
    }
    if(!current?.initialized || !Number.isInteger(current.physicalTabs) || current.physicalTabs<1)
      current=await extensionCall(null,'workspace.ensure',{name});
    return current;
  });
  return {managed_chrome_pid:actual.pid,group_id:state.groupId,physical_tabs:state.physicalTabs};
}
const managedChromeGuard=createManagedChromeGuard(guardManagedChrome,{
  intervalMs:Number(process.env.WEBHELM_CHROME_GUARD_INTERVAL_MS||15000),
  onError:error=>console.warn(`WebHelm managed Chrome health check: ${error.message}`),
});

function adoptPopup(info){if(info?.type!=='page'||!info.openerId)return;const owner=targets.get(info.openerId);if(owner){owner.targets.add(info.targetId);targets.set(info.targetId,owner)}}
async function attach(s,targetId,b=null){b ||= await connectBrowser();const {sessionId}=await b.send('Target.attachToTarget',{targetId,flatten:true});s.targets.add(targetId);s.attachments.set(targetId,sessionId);targets.set(targetId,s);for(const d of ['Page','DOM','Runtime','Network'])await b.send(`${d}.enable`,{},sessionId);for(const dispose of s.eventDisposers?.get(targetId)||[])dispose();const removers=[];for(const method of ['Page.loadEventFired','Page.domContentEventFired','Page.javascriptDialogOpening','Page.javascriptDialogClosed','Runtime.exceptionThrown','Network.requestWillBeSent','Network.responseReceived','Network.loadingFailed','Network.loadingFinished'])removers.push(b.on(method,(params,owner)=>{if(owner===sessionId){if(s.events.length>=500)s.events.shift();const safe=diagnosticEvent(method,params);if(safe)s.events.push({method,params:safe,target_id:targetId})}}));s.eventDisposers?.set(targetId,removers);return sessionId}
function sidFor(s,targetId=s.targetId){const sid=s.attachments.get(targetId);if(!sid)throw new Error(`target ${targetId} is not attached to this session`);return sid}
async function evaluate(s,expression,targetId=s.targetId,awaitPromise=true){if(s.poisoned || s.closing)throw Error('Session execution expired or closing');if(!s.targets.has(targetId))throw Error('cannot evaluate a target outside the active WebHelm session');const b=await connectBrowser();if(s.poisoned || s.closing)throw Error('Session execution expired or closing');const r=await b.send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise,userGesture:true},sidFor(s,targetId));if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result?.value}
async function cdp(s,method,params={},targetId=s.targetId){if(s.poisoned || s.closing)throw Error('Session execution expired or closing');if(method==='Target.createTarget')throw Error('Target.createTarget is disabled; use new_tab(url)');if(method==='Target.attachToTarget'||method==='Target.detachFromTarget')throw Error('direct target attachment changes are disabled in WebHelm sessions');if(['Target.closeTarget','Target.activateTarget'].includes(method)&&!s.targets.has(params.targetId))throw Error('cannot operate on a tab outside the active WebHelm session');return connectBrowser().then(browser=>{if(s.poisoned || s.closing)throw Error('Session execution expired or closing');if(method.startsWith('Target.')||method.startsWith('Browser.')||method.startsWith('ServiceWorker.'))return browser.send(method,params);return browser.send(method,params,sidFor(s,targetId));})}
function makeHelpers(s){
 const h={
  js:(expression,target_id)=>evaluate(s,expression,target_id||s.targetId),
  async goto_url(url,{wait=true}={}){await cdp(s,'Page.navigate',{url});if(wait)await h.wait_for_load();return h.page_info()},
  async wait_for_response(options){
    responseOptions(options);
    const target=s.targetId;
    const browser=await connectBrowser();
    const owned=()=>!s.poisoned&&!s.closing&&s.targetId===target&&s.targets.has(target);
    if(!owned())return null;
    return observeJsonResponse(browser,sidFor(s,target),options,owned);
  },
  async current_tab(){const info=await cdp(s,'Target.getTargetInfo',{targetId:s.targetId});return info.targetInfo},
  async new_tab(url='about:blank') {
    const browser=await connectBrowser();
    if(s.poisoned || s.closing)throw Error('Session execution expired or closing');
    let targetId,lease;
    if(s.workspaceSupported){
      ({lease,targetId}=await acquireIdentityLease(s));
      if(s.poisoned || s.closing){
        try{await extensionCall(s,'workspace.release',{name:s.workspace,tabId:lease.tabId});}
        finally{pendingLeaseTabIds.delete(lease.tabId);}
        throw Error('Session execution expired');
      }
      s.leasedTabs.set(targetId,lease.tabId);
      s.idleUrls.set(targetId,lease.idleUrl);
      pendingLeaseTabIds.delete(lease.tabId);
    }else ({targetId}=await browser.send('Target.createTarget',{url:'about:blank'}));
    await attach(s,targetId);
    s.targetId=targetId;
    if(url!=='about:blank')await browser.send('Page.navigate',{url},sidFor(s,targetId));
    else if(lease)await browser.send('Page.navigate',{url:'about:blank'},sidFor(s,targetId));
    return targetId;
  },
  async close_tab(target) {
    const tid=typeof target==='string'?target:(target?.targetId||target?.target_id)||s.targetId;
    if(!s.targets.has(tid))throw Error('cannot close a tab outside the active WebHelm Session');
    return leaseMutex(s.workspace).run(async()=>{
      const browser=await connectBrowser();
      if(s.poisoned || s.closing)throw Error('Session execution expired or closing');
      await removeInitScripts(s,tid);
      if(s.leasedTabs.has(tid))await navigateIdle(browser,s,tid,s.idleUrls.get(tid));
      else await browser.send('Target.closeTarget',{targetId:tid}); // Popup without pool slot.
      const attachment=s.attachments.get(tid);
      if(attachment)await browser.send('Target.detachFromTarget',{sessionId:attachment}).catch(()=>{});
      s.leasedTabs.delete(tid);s.idleUrls.delete(tid);s.targets.delete(tid);s.attachments.delete(tid);
      for(const dispose of s.eventDisposers.get(tid)||[])dispose();
      s.eventDisposers.delete(tid);targets.delete(tid);
      if(s.targetId===tid)s.targetId=s.targets.values().next().value;
      return {closed:true,target_id:tid,returned_to_idle:true};
    });
  },
  async page_info(){return evaluate(s,'({url:location.href,title:document.title,readyState:document.readyState})')},
  async wait_for_load(timeout=15000){const end=Date.now()+timeout;while(Date.now()<end){try{if(await evaluate(s,'document.readyState')==='complete')return true}catch{}await delay(100)}throw Error('page load timed out')},
  async wait_for_element(selector, options={}) {
    const timeout = typeof options === 'number' ? options * 1000 : (options.timeout ?? 10) * 1000;
    const visible = typeof options === 'object' ? !!options.visible : false;
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try {
        if (await evaluate(s, `(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return false;if(!${visible})return true;const r=e.getBoundingClientRect();return r.width>0&&r.height>0})()`)) return true;
      } catch {}
      await delay(100);
    }
    return false;
  },
  async fill_input(selector,text){if(!await h.wait_for_element(selector))throw Error(`element not found: ${selector}`);return evaluate(s,`(()=>{const e=document.querySelector(${JSON.stringify(selector)});const set=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value')?.set;if(set)set.call(e,${JSON.stringify(String(text))});else e.textContent=${JSON.stringify(String(text))};e.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:${JSON.stringify(String(text))}}));e.dispatchEvent(new Event('change',{bubbles:true}));return true})()`)},
  async click(selector){if(!await h.wait_for_element(selector))throw Error(`element not found: ${selector}`);return evaluate(s,`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.click();return true})()`)},
  async capture_screenshot(pathname){const b=await connectBrowser();if(s.poisoned || s.closing)throw Error('Session execution expired or closing');const data=await b.send('Page.captureScreenshot',{format:'png'},sidFor(s));if(s.poisoned || s.closing)throw Error('Session execution expired or closing');if(pathname)fs.writeFileSync(pathname,Buffer.from(data.data,'base64'));return data.data},
  async snapshot(interactive_only=false){const generation=++s.snapshotGeneration;s.snapshotTargetId=s.targetId;const sessionId=JSON.stringify(s.session_id);const result=await evaluate(s,`(()=>{let n=0;const generation=${JSON.stringify(generation)},sessionId=${sessionId};const xs=[...document.querySelectorAll('button,a,input,textarea,select,[role],[tabindex]')].filter(e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width&&r.height&&s.visibility!=='hidden'&&s.display!=='none'});return xs.map(e=>{const id='d'+sessionId+'-'+generation+'-e'+(++n);e.setAttribute('data-ref',id);const role=e.getAttribute('role')||({BUTTON:'button',A:'link',INPUT:'textbox',TEXTAREA:'textbox',SELECT:'combobox'}[e.tagName]||e.tagName.toLowerCase());const name=e.getAttribute('aria-label')||e.innerText||e.value||e.placeholder||'';return '- '+role+' '+JSON.stringify(name.trim().slice(0,100))+' [ref='+id+']'}).join('\\n')})()`);return result||''},
  async workspace_status(){return extensionCall(s,'workspace.status',{name:s.workspace})},
  async workspace_capacity(){const r=await h.workspace_status();const idle=Array.isArray(r.idleTabIds)?r.idleTabIds.length:null,leased=Array.isArray(r.leasedTabIds)?r.leasedTabIds.length:null;return {name:r.name,poolSize:r.poolSize??null,maxCapacity:r.maxCapacity??r.poolSize??null,physicalTabs:r.physicalTabs??(idle!==null&&leased!==null?idle+leased:null),idle,leased,available:Number.isInteger(r.maxCapacity??r.poolSize)&&leased!==null?Math.max(0,(r.maxCapacity??r.poolSize)-leased):null}} ,
  async workspace_list(){return extensionCall(s,'workspace.list')},
  async wait(seconds){return delay(seconds*1000)},
  async sleep(milliseconds){return delay(milliseconds)},
  async type_text(text){return cdp(s,'Input.insertText',{text:String(text)})},
  async press_key(key){
    const codes={Escape:27,ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,Enter:13,Tab:9,Backspace:8,Delete:46};
    if(!Object.hasOwn(codes,key))throw Error('unsupported key');
    const p={key,code:key,windowsVirtualKeyCode:codes[key]};
    await cdp(s,'Input.dispatchKeyEvent',{...p,type:'keyDown'});
    await cdp(s,'Input.dispatchKeyEvent',{...p,type:'keyUp'});
  },
  async upload_file(selector, filename,{deep=false,sha256}={}){
    const files=(Array.isArray(filename)?filename:[filename]).map(f=>path.resolve(f));
    if(!files.length||files.some(f=>!fs.statSync(f).isFile()))throw Error('invalid upload files');
    const root=await cdp(s,'DOM.getDocument',{depth:-1});
    let {nodeId}=await cdp(s,'DOM.querySelector',{nodeId:root.root.nodeId,selector});
    let searchId;
    try {
      if(!nodeId&&deep){
        const search=await cdp(s,'DOM.performSearch',{query:selector});
        searchId=search.searchId;
        if(search.resultCount!==1)throw Error('file input search must match exactly one element');
        const found=await cdp(s,'DOM.getSearchResults',{searchId,fromIndex:0,toIndex:1});
        nodeId=found.nodeIds?.[0];
      }
      if(!nodeId)throw Error('upload input not found: '+selector);
      if(sha256!==undefined){
        if(files.length!==1||!/^([a-f0-9]{64})$/i.test(sha256))throw Error('invalid upload hash');
        const observed=crypto.createHash('sha256').update(fs.readFileSync(files[0])).digest('hex');
        if(observed!==sha256.toLowerCase())throw Error('upload_media_hash_mismatch');
      }
      await cdp(s,'DOM.setFileInputFiles',{nodeId,files});
      return {uploaded:true};
    } finally {if(searchId)await cdp(s,'DOM.discardSearchResults',{searchId}).catch(()=>{});}
  },
  async add_init_script(source){
    const target=s.targetId;
    const r=await cdp(s,'Page.addScriptToEvaluateOnNewDocument',{source:String(source)},target);
    if(!r.identifier)throw Error('init script registration not confirmed');
    if(!s.initScripts.has(target))s.initScripts.set(target,new Set());
    s.initScripts.get(target).add(r.identifier);
    return {registered:true};
  },
  async list_frames(){
    const result=await cdp(s,'Page.getFrameTree');
    const out=[];
    const visit=t=>{if(t?.frame)out.push({id:t.frame.id,url:t.frame.url});for(const c of t?.childFrames||[])visit(c);};
    visit(result.frameTree);
    return out;
  },
  async js_in_frame(frameId,expression){
    const target=s.targetId;
    if(!(await h.list_frames()).some(f=>f.id===frameId)||target!==s.targetId)
      throw Error('frame outside active Session target');
    const world=await cdp(s,'Page.createIsolatedWorld',{frameId,worldName:'webhelm-frame'},target);
    const r=await cdp(s,'Runtime.evaluate',{expression:String(expression),contextId:world.executionContextId,returnByValue:true,awaitPromise:true},target);
    if(r.exceptionDetails)throw Error(r.exceptionDetails.text||'frame evaluation failed');
    return r.result?.value;
  },
  async list_tabs(){
    const {targetInfos=[]}=await connectBrowser().then(b=>b.send('Target.getTargets'));
    return targetInfos.filter(t=>t.type==='page'&&s.targets.has(t.targetId));
  },
  async switch_tab(target){
    const tid=typeof target==='string'?target:target?.targetId||target?.target_id;
    if (!s.targets.has(tid)) throw Error('cannot switch to a tab outside the active WebHelm session');
    if (!s.attachments.has(tid)) await attach(s,tid);
    s.targetId=tid;
    return tid;
  },
  async activate_tab(target){
    const tid=typeof target==='string'?target:target?.targetId||target?.target_id||s.targetId;
    if (!s.targets.has(tid)) throw Error('cannot activate a tab outside the active WebHelm session');
    return cdp(s,'Target.activateTarget',{targetId:tid});
  },
  events(){const e=s.events.filter(e=>e.target_id===s.targetId);s.events=s.events.filter(e=>e.target_id!==s.targetId);return e},
  async current_url(){return (await h.page_info()).url},
  async title(){return (await h.page_info()).title}
 };
 // Revoke even helper references retained by unresolved async VM scripts.
 // A rejected async VM execution does not cancel browser operations it
 // already started. Keep their tab ownership until those operations settle.
 const effectHelpers=new Set(['js','goto_url','wait_for_response','new_tab','close_tab','fill_input','press_key','add_init_script','list_frames','js_in_frame',
   'click','capture_screenshot','snapshot','type_text','upload_file','switch_tab','activate_tab']);
 const guardHelper=(helper,hasEffect)=>(...args)=>{
   if(s.poisoned || s.closing)throw Error('Session execution expired or closing');
   if(!hasEffect)return helper(...args);
   s.pendingEffects++;
   try{
     return Promise.resolve(helper(...args)).finally(()=>{s.pendingEffects--;});
   }catch(error){s.pendingEffects--;throw error;}
 };
 for(const [name,helper] of Object.entries(h)){
   if(typeof helper==='function')h[name]=guardHelper(helper,effectHelpers.has(name));
 }
 const webmcpOperation=async(operation,options)=>{
   const target=s.targetId;
   const browser=await connectBrowser();
   const owned=()=>!s.poisoned&&!s.closing&&s.targetId===target&&s.targets.has(target);
   if(!owned())return null;
   return operation(browser,sidFor(s,target),options,owned);
 };
 h.webmcp=createWebMCPNamespace({
   list:guardHelper((options)=>webmcpOperation(listWebMCPTools,webmcpListOptions(options)),true),
   read:guardHelper((name,input,options)=>webmcpOperation(readWebMCPTool,webmcpReadOptions(name,input,options)),true),
 });
 Object.defineProperty(h,'target_id',{get:()=>s.targetId});
 Object.defineProperty(h,'targetId',{get:()=>s.targetId});
 return h;
}

async function makeExtendedHelpers(s){
  const h=makeHelpers(s);
  const custom=await loadUserHelpers(path.join(LOCAL_ROOT,'helpers'),h,async(execute,args)=>{
    if(s.poisoned||s.closing)throw Error('Session execution expired or closing');
    const target=s.targetId;
    let active=true;
    const check=()=>{
      if(!active||s.poisoned||s.closing||s.targetId!==target||!s.targets.has(target))
        throw Error('user helper capability expired');
    };
    const broker=Object.freeze({
      async cdp(method,params={}){
        check();params=JSON.parse(JSON.stringify(params));validateExtensionCommand(method,params);
        s.pendingEffects++;
        try {
          const result=await cdp(s,method,params,target);
          check();return result;
        } finally{s.pendingEffects--;}
      },
      events(){check();return h.events();},
    });
    s.pendingEffects++;
    try{return await execute(broker,...args);}
    finally{active=false;s.pendingEffects--;}
  });
  Object.assign(h,custom);
  return h;
}
async function removeInitScripts(s,target){
  const ids=s.initScripts?.get(target);
  if(!ids)return;
  // Cleanup uses the internal transport even while a Session is closing.
  const browser=await connectBrowser();
  for(const identifier of ids)
    await browser.send('Page.removeScriptToEvaluateOnNewDocument',{identifier},sidFor(s,target));
  s.initScripts.delete(target);
}

function demoTransport(s) {
  return {
    get viewport() { return s.demoViewport || { width: 0, height: 0 }; },
    get snapshotGeneration() { return s.snapshotGeneration || 0; },
    get snapshotTargetId() { return s.snapshotTargetId; },
    get captureDiagnostics() { return { events:s.demoCaptureEventCount||0, lastOwner:s.demoCaptureLastOwner||null }; },
    async evaluate(expression, targetId) { return evaluate(s, expression, targetId || s.targetId); },
    async inspectViewport() {
      const viewport = await evaluate(s, '({width:window.innerWidth,height:window.innerHeight,devicePixelRatio:window.devicePixelRatio})', s.targetId);
      if (!Number.isInteger(viewport?.width) || viewport.width <= 0 ||
          !Number.isInteger(viewport?.height) || viewport.height <= 0) {
        throw Error('Demo viewport is unavailable');
      }
      s.demoViewport = viewport;
      return viewport;
    },
    async startCapture(onFrame) {
      const browser = await connectBrowser();
      const sessionId = sidFor(s, s.targetId);
      await browser.send('Target.activateTarget', { targetId: s.targetId });
      await browser.send('Page.bringToFront', {}, sessionId);
      const disposer = browser.on('Page.screencastFrame', (params, owner) => {
        s.demoCaptureEventCount=(s.demoCaptureEventCount||0)+1;
        s.demoCaptureLastOwner=owner||null;
        if (owner !== sessionId) return;
        onFrame({ data: params.data, width: params.metadata?.deviceWidth, height: params.metadata?.deviceHeight });
        browser.send('Page.screencastFrameAck', { sessionId: params.sessionId }, sessionId).catch(() => {});
      });
      s.demoCaptureDisposer = disposer;
      try {
        await browser.send('Page.startScreencast', {
          format: 'jpeg', everyNthFrame: 1, maxWidth: 1280, maxHeight: 720,
        }, sessionId);
        // Request a compositor paint so the live screencast emits its first frame; only screencast events are encoded.
        await browser.send('Page.captureScreenshot', { format: 'jpeg', quality: 80 }, sessionId);
      } catch(error) {
        s.demoCaptureDisposer = null;
        disposer();
        throw error;
      }
    },
    async stopCapture() {
      const disposer = s.demoCaptureDisposer;
      s.demoCaptureDisposer = null;
      disposer?.();
      const browser = await connectBrowser();
      await browser.send('Page.stopScreencast', {}, sidFor(s, s.targetId)).catch(() => {});
    },
  };
}

function activeDemoEngine(s) {
  const engine = s.demoEngine;
  if (!engine) throw Error('Demo Engine is not initialized for this Session');
  return engine;
}

function integerOption(value, name, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw Error(`${name} requires an integer ${minimum}..${maximum}`);
  }
  return value;
}

function requiredPathOption(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw Error(`${name} requires a nonempty path`);
  return path.resolve(value);
}

async function demoRequest(req) {
  const s = sessions.get(req.session_id);
  if (!s || s.closing || s.poisoned) throw Error(`unknown session_id: ${req.session_id} (missing or closing)`);
  if (s.workspace !== 'WebHelm') throw Error('Demo Engine supports WebHelm CLI-owned Sessions only');
  s.inFlight++;
  try {
    return await s.mutex.run(async() => {
      if (s.closing || s.poisoned) throw Error('session closing or expired');
      s.last_used_at = Date.now();
      const demoCommand = String(req.command || '');
      if (String(req.command || '') === 'start_recording') {
        requiredPathOption(req.output_dir, 'start_recording output_dir');
        integerOption(req.fps === undefined ? 15 : req.fps, 'fps', 1, 30);
        await requireMediaCommands();
      }
      if (demoCommand === 'start_recording') {
        const outputDir = requiredPathOption(req.output_dir, 'start_recording output_dir');
        let outputStats=null;
        try { outputStats=fs.lstatSync(outputDir); }
        catch(error) { if(error.code!=='ENOENT')throw error; }
        if (outputStats?.isSymbolicLink()) throw Error('Capture output directory must not be a symbolic link');
        if (!outputStats) fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
        else if (!outputStats.isDirectory()) throw Error(`Capture output path is not a directory: ${outputDir}`);
        else if (fs.readdirSync(outputDir).length) throw Error(`Capture output already exists: ${outputDir}`);
        fs.chmodSync(outputDir, 0o700);
      }
      if (demoCommand === 'stop_recording') {
        const outputDir = requiredPathOption(req.output_dir, 'stop_recording output_dir');
        if (outputDir !== s.demoOutputDir) throw Error('stop_recording output_dir must match start_recording output_dir');
        if (!s.demoCapture) throw Error('Demo capture unavailable; recording cannot honestly produce video');
        requiredPathOption(req.markcut, 'markcut');
      }
      if (!s.demoEngine) {
        const transport = demoTransport(s);
        s.demoViewport = await transport.inspectViewport();
        s.demoEngine = new DemoEngine(s, transport);
      }
      const engine = activeDemoEngine(s);
      if (engine.state?.recording && s.targetId !== engine.targetId) {
        throw Error('Demo recording owns the tab active at start; stop it before switching tabs');
      }
      engine.targetId = s.targetId;
      const previousEngine = activeDemoEngine(s);
      const result = req.command === 'start_recording' ? null : await previousEngine.execute(demoCommand, req.arguments || {});
      if (req.command === 'start_recording') {
        const outputDir = requiredPathOption(req.output_dir, 'start_recording output_dir');
        const capture = new DemoCapture(engine.transport, outputDir, integerOption(req.fps === undefined ? 15 : req.fps, 'fps', 1, 30));
        try {
          await capture.start();
          const started = await engine.execute(demoCommand, req.arguments || {});
          s.demoCapture = capture;
          s.demoOutputDir = outputDir;
          started.capture_started = true;
          return started;
        } catch(error) {
          previousEngine.dispose();
          await capture.dispose().catch(() => {});
          throw error;
        }
      }
      if (req.command === 'stop_recording') {
        const outputDir = requiredPathOption(req.output_dir, 'stop_recording output_dir');
        const capture = s.demoCapture;
        try {
          const exported = await capture.stop({
            destination: outputDir,
            timeline: result,
            markcut: req.markcut,
            render: req.render === true,
            voice: req.voice !== false,
            fps: integerOption(req.fps === undefined ? 15 : req.fps, 'fps', 1, 30),
            markcut: requiredPathOption(req.markcut, 'markcut'),
          });
          result.video_recorded = true;
          result.export = exported;
        } finally {
          await capture.dispose();
          s.demoCapture = null;
          s.demoOutputDir = null;
        }
      }
      return result;
    });
  } finally { s.inFlight--; s.last_used_at = Date.now(); }
}
const EXTENSION_ID='kkkpgmhpoeceojalkpfdidffdfnlgdog';
const EXTENSION_PREFIX=`chrome-extension://${EXTENSION_ID}/`;
let debuggerSession=null;
function extensionConfigured(){
  if(process.env.WEBHELM_NO_PROFILE_EXTENSION_PROBE==='1')return false;
  // A sleeping MV3 worker has no CDP target. Chrome records the installed
  // extension in Secure Preferences even when no extension page is open.
  for(const filename of ['Default/Secure Preferences','Default/Preferences']){
    try{
      const config=JSON.parse(fs.readFileSync(path.join(PROFILE_DIR,filename),'utf8'));
      const extension=config.extensions?.settings?.[EXTENSION_ID];
      if(extension)return extension.state!==0;
    }catch{}
  }
  return false;
}
async function evaluateExtension(browser,sessionId,expression){
  const result=await browser.send('Runtime.evaluate',{
    expression,returnByValue:true,awaitPromise:true},sessionId);
  if(result.exceptionDetails)throw Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text||'extension evaluation failed');
  const value=result.result?.value;
  if(!value?.ok)throw Error(value?.error?.message||'workspace extension RPC failed');
  return value.result;
}
// Extension service-worker RPC uses one debugger attachment and must not
// race concurrent capacity polls, migration and browser Session allocation.
const extensionRpcMutex=new Mutex();
async function extensionCall(session,method,args={}) {
  return extensionRpcMutex.run(()=>extensionCallSerialized(session,method,args));
}
async function extensionCallSerialized(_session,method,args={}) {
  const browser=await connectBrowser();
  const request=JSON.stringify({method,args});
  const {targetInfos=[]}=await browser.send('Target.getTargets');
  const worker=targetInfos.find(t=>t.type==='service_worker'&&t.url.startsWith(EXTENSION_PREFIX));
  if(worker){
    if(debuggerSession?.targetId!==worker.targetId){
      debuggerSession=null;
      const {sessionId}=await browser.send('Target.attachToTarget',{targetId:worker.targetId,flatten:true});
      debuggerSession={targetId:worker.targetId,sessionId};
    }
    try{return await evaluateExtension(browser,debuggerSession.sessionId,
      `globalThis.browserWorkspaceManagerRpc(${request})`);
    }catch(error){debuggerSession=null;throw error;}
  }
  // Pages (including an agent-opened extension page) cannot mutate groups.
  // Wake the MV3 worker using a read-only message, then invoke the actual
  // operation directly in the worker over daemon-owned CDP.
  const page=targetInfos.find(t=>t.type==='page'&&t.url.startsWith(EXTENSION_PREFIX)&&
    (t.url.includes('/workspace.html')||t.url.includes('/helm.html')));
  if(!page && !extensionConfigured())
    throw Error('WebHelm workspace extension is not installed or enabled');
  const wakeTarget=page?.targetId||(await browser.send('Target.createTarget',{
    url:`${EXTENSION_PREFIX}helm.html?webhelm_wakeup=1`,background:true})).targetId;
  const temporary=!page;
  let wakeSession;
  try {
    ({sessionId:wakeSession}=await browser.send('Target.attachToTarget',{targetId:wakeTarget,flatten:true}));
    let awake=false;
    for(let attempt=0;attempt<20;attempt++){
      try{
        await evaluateExtension(browser,wakeSession,
          'chrome.runtime.sendMessage({method:"workspace.list"})');
        awake=true;break;
      }catch(error){
        if(attempt===19)throw error;
        await delay(100);
      }
    }
    if(!awake)throw Error('WebHelm Extension did not awaken');
  } finally {
    if(wakeSession)await browser.send('Target.detachFromTarget',{sessionId:wakeSession}).catch(()=>{});
    if(temporary)await browser.send('Target.closeTarget',{targetId:wakeTarget}).catch(()=>{});
  }
  for(let attempt=0;attempt<30;attempt++){
    const {targetInfos:updated=[]}=await browser.send('Target.getTargets');
    const active=updated.find(t=>t.type==='service_worker'&&t.url.startsWith(EXTENSION_PREFIX));
    if(active){
      const {sessionId}=await browser.send('Target.attachToTarget',{targetId:active.targetId,flatten:true});
      debuggerSession={targetId:active.targetId,sessionId};
      try{return await evaluateExtension(browser,sessionId,
        `globalThis.browserWorkspaceManagerRpc(${request})`);}
      catch(error){debuggerSession=null;throw error;}
    }
    await delay(100);
  }
  throw Error('WebHelm Extension Service Worker did not become available after wake');
}

function jsonSafe(value){try{JSON.stringify(value);return {value}}catch{return {value_repr:String(value)}}}
async function createSession(req={}) {
  if(upgradePending||actionsActivating)throw Error('WebHelm Runtime or Actions are updating; retry Session start');
  pendingSessionStarts++;
  try {
  const browser=await connectBrowser();
  const sid=crypto.randomBytes(8).toString('hex');
  const s={session_id:sid, workspace:req.workspace||await defaultWorkspaceName(), targetId:null,
    rootTargetId:null, workspaceSupported:false,targets:new Set(), attachments:new Map(), eventDisposers:new Map(),
    leasedTabs:new Map(), idleUrls:new Map(), initScripts:new Map(), mutex:new Mutex(), events:[], namespace:null,context:null,
    inFlight:0, pendingEffects:0, closing:false, poisoned:false, last_used_at:Date.now(), snapshotGeneration:0, snapshotTargetId:null};
  let targetId,lease;
  try {
    if(req.file!==undefined){
      if(req.url!==undefined)throw Error('--file and --url are mutually exclusive');
      s.localFileServer=await startLocalFileServer(req.file);
      req={...req,url:s.localFileServer.url};
    }
    if(await extensionSupported()) {
      ({lease,targetId}=await acquireIdentityLease(s));
      s.leasedTabs.set(targetId,lease.tabId);
      s.idleUrls.set(targetId,lease.idleUrl);
      s.workspaceSupported=true;
    } else {
      if(process.env.WEBHELM_NO_PROFILE_EXTENSION_PROBE!=='1')throw Error('Managed WebHelm Extension unavailable; refusing unmanaged Tab allocation');
      ({targetId}=await browser.send('Target.createTarget',{url:'about:blank'}));
    }
    s.targetId=targetId;
    s.rootTargetId=targetId;
    await attach(s,targetId);
    if(req.url && req.url!=='about:blank')await browser.send('Page.navigate',{url:req.url},sidFor(s,targetId));
    else if (lease) await browser.send('Page.navigate',{url:'about:blank'},sidFor(s,targetId));
    const h=await makeExtendedHelpers(s);
    s.namespace={...h,helpers:h,session_id:sid};
    s.context=vm.createContext(s.namespace);
    sessions.set(sid,s);
    if(lease)pendingLeaseTabIds.delete(lease.tabId);
    return {session_id:sid,workspace:s.workspace,target_id:targetId,
      url:req.url||'about:blank',workspace_supported:!!lease};
  }catch(error){
    await s.localFileServer?.close();
    if(lease){
      try{await extensionCall(s,'workspace.release',{name:s.workspace,tabId:lease.tabId});}
      catch{if(targetId)await browser.send('Target.closeTarget',{targetId}).catch(()=>{});}
      finally{pendingLeaseTabIds.delete(lease.tabId);}
    }else if(targetId)await browser.send('Target.closeTarget',{targetId}).catch(()=>{});
    throw error;
  }
  } finally { pendingSessionStarts--; }
}

// Agent-driven Design Mode uses the same Extension Split View operation as
// the per-Session popup button. The daemon owns the Session and sends an
// authoritative ownership snapshot before asking Chrome to split.
async function enableDesignMode(s) {
  await extensionCall(null,'workspace.control.heartbeat',{
    sessions:visibleSessions(),queue:queueRegistry?.list().items||[],
  });
  const split=await extensionCall(null,'workspace.control.design.enable',{sessionId:s.session_id});
  s.designWasEnabled=true;
  return split;
}

function requireCliDesignSession(id) {
  const s=sessions.get(id);
  if(!s || s.workspace!=='WebHelm' || s.closing || s.poisoned)
    throw Error('No active WebHelm Session: '+id);
  return s;
}

async function startDesignMode(req) {
  if(req.file!==undefined&&req.url!==undefined)throw Error('--file and --url are mutually exclusive');
  const raw=String(req.url||'');
  let url;
  if(req.file===undefined){
    try { url=new URL(raw); } catch { throw Error('Design Mode requires a valid site URL'); }
    if(url.protocol!=='https:' && !(url.protocol==='http:' &&
        ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))
      throw Error('Design Mode requires HTTPS (or local HTTP)');
  }
  const started=await createSession({workspace:'WebHelm',...(req.file!==undefined?{file:req.file}:{url:url.href})});
  const s=requireCliDesignSession(started.session_id);
  s.designOwned=true;
  s.designUrl=started.url;
  try {
    const split=await enableDesignMode(s);
    return {...started,design_mode:true,split,site:started.url};
  } catch(error) {
    try { await stopSession(s.session_id); }
    catch(cleanup) { throw Error(error.message+'; Session rollback failed: '+cleanup.message); }
    throw error;
  }
}

async function attachDesignMode(id) {
  const s=requireCliDesignSession(id);
  const split=await enableDesignMode(s);
  return {session_id:id,design_mode:true,attached:true,split};
}

async function stopDesignMode(id) {
  const s=requireCliDesignSession(id);
  const split=await extensionCall(null,'workspace.control.design.disable',{sessionId:id});
  if(!s.designOwned) return {session_id:id,design_mode:false,session_stopped:false,split};
  const stopped=await stopSession(id);
  return {session_id:id,design_mode:false,session_stopped:true,split,stopped};
}

async function designStatus() {
  const ids=await extensionCall(null,'workspace.control.design.sessions');
  const active=new Set(Array.isArray(ids)?ids:[]);
  return {sessions:[...sessions.values()].filter(s=>s.workspace==='WebHelm'&&active.has(s.session_id))
    .map(s=>({session_id:s.session_id,url:s.designUrl||null,created_by_design:!!s.designOwned,
      last_used_at:s.last_used_at}))};
}

async function targetForUrl(url){for(let i=0;i<100;i++){const {targetInfos=[]}=await connectBrowser().then(b=>b.send('Target.getTargets'));const match=targetInfos.find(t=>t.type==='page'&&t.url===url);if(match)return match.targetId;await delay(50)}return null}
async function extensionSupported() {
  const browser=await connectBrowser();
  const {targetInfos=[]}=await browser.send('Target.getTargets');
  const installed=targetInfos.some(t=>t.url?.startsWith(EXTENSION_PREFIX))||extensionConfigured();
  if(!installed)return false;
  let error;
  for(let attempt=0;attempt<3;attempt++){
    try{await extensionCall({workspace:'WebHelm'},'workspace.list');return true;}
    catch(e){error=e;if(attempt<2)await delay(150);}
  }
  throw Error(`WebHelm extension installed but RPC unavailable: ${error?.message||'unknown'}`);
}

async function execute(req) {
  const s=sessions.get(req.session_id);
  if(!s || s.closing || s.poisoned)throw Error(`unknown session_id: ${req.session_id} (missing or closing)`);
  s.inFlight++;
  try {return await s.mutex.run(async()=>{
    if(s.closing || s.poisoned)throw Error('session closing or expired');
    s.last_used_at=Date.now();
    const logs=[],errors=[];
    const sandbox={...s.namespace};
    sandbox.console={log:(...x)=>logs.push(x.map(v=>typeof v==='string'?v:JSON.stringify(v)).join(' ')),error:(...x)=>errors.push(x.map(v=>typeof v==='string'?v:JSON.stringify(v)).join(' ')),warn:(...x)=>errors.push(x.map(v=>typeof v==='string'?v:JSON.stringify(v)).join(' '))};
    s.context=vm.createContext(sandbox);
    try {
      let source=String(req.code||'').replace(/(^|\n)\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g,'$1globalThis.$2 =');
      const lines=source.trimEnd().split('\n');
      const last=lines.at(-1)?.trim()||'';
      if(last&&!last.endsWith(';')&&!/^(return|throw|if|for|while|function|class|\}|\/\/)/.test(last))lines[lines.length-1]=`return (${last})`;
      source=lines.join('\n');
      const script=new vm.Script(`(async()=>{${source}\n})()`,{filename:'<webhelm-session>'});
      const timeoutMs=Math.max(30,Math.min(30000,Number(process.env.WEBHELM_SESSION_EXEC_TIMEOUT_MS)||30000));
      const result=await withinDeadline(
        Promise.resolve().then(()=>script.runInContext(s.context,{timeout:timeoutMs})),timeoutMs,'Session exec');
      if(s.poisoned)throw Error('Session expired during execution');
      Object.assign(s.namespace,sandbox);
      const out={session_id:s.session_id,workspace:s.workspace,target_id:s.targetId,ok:true,stdout:logs.join('\n'),stderr:errors.join('\n')};
      if(result!==undefined)Object.assign(out,jsonSafe(result));
      return out;
    }catch(e){if(e instanceof SessionDeadlineError || (e?.message||'').includes('Script execution timed out'))s.poisoned=true;return {session_id:s.session_id,workspace:s.workspace,target_id:s.targetId,ok:false,stdout:logs.join('\n'),stderr:errors.join('\n'),error:`${e.name}: ${e.message}`}}
  });} finally {s.inFlight--;s.last_used_at=Date.now();}
}

async function targetUrl(browser,targetId) {
  const reply=await browser.send('Target.getTargetInfo',{targetId});
  return reply.targetInfo?.url||'';
}

async function navigateIdle(browser,s,targetId,idleUrl){
  if(!idleUrl)throw Error('missing idle URL for owned tab');
  if(sameIdleUrl(await targetUrl(browser,targetId),idleUrl))return;
  await browser.send('Page.navigate',{url:idleUrl},sidFor(s,targetId));
  for(let i=0;i<60;i++){
    if(sameIdleUrl(await targetUrl(browser,targetId),idleUrl))return;
    await delay(50);
  }
  throw Error('idle navigation not confirmed; Session retained');
}

// Must be invoked while the workspace's allocation mutex is held.
async function closeSessionOwned(s){
  if(sessions.get(s.session_id)!==s)return {session_id:s.session_id,already_closed:true};
  s.closing=true;
  s.poisoned=true; // Revoke delayed helpers after terminal close.
  let release_error=null;
  try {
    // User's companion thread must leave the managed group before Session
    // release returns this tab to the pool. Old extensions may lack the RPC.
    if (s.workspaceSupported) {
      const activeDesignIds=await extensionCall(null,'workspace.control.design.records');
      if (Array.isArray(activeDesignIds) && activeDesignIds.includes(s.session_id))
        await extensionCall(null,'workspace.control.design.closeSession',{sessionId:s.session_id});
    }
    const returnedTabs=s.leasedTabs.size;
    const closedChildTabs=s.targets.size - returnedTabs;
    await s.mutex.run(async()=>{
      try {
        await s.demoCapture?.dispose();
        s.demoCaptureDisposer?.();
        s.demoEngine?.dispose();
      } finally {
        s.demoCapture=null;s.demoCaptureDisposer=null;s.demoEngine=null;s.demoOutputDir=null;
      }
      const browser=await connectBrowser();
      // Return managed tabs to their original Extension pool; keep their CDP targets.
      for(const tid of [...s.targets]){
        if(s.attachments.has(tid))await removeInitScripts(s,tid);
        if(s.leasedTabs.has(tid)){
          await navigateIdle(browser,s,tid,s.idleUrls.get(tid));
        } else {
          // Unleased child popup targets have no managed pool slot.
          await browser.send('Target.closeTarget',{targetId:tid});
        }
      }
      for(const [,attachment] of s.attachments)await browser.send('Target.detachFromTarget',{sessionId:attachment}).catch(()=>{});
      for(const [tid,disposers] of s.eventDisposers){for(const dispose of disposers)dispose();targets.delete(tid);}
      for(const tid of s.targets)targets.delete(tid);
      s.targets.clear();s.attachments.clear();s.leasedTabs.clear();s.idleUrls.clear();s.eventDisposers.clear();
      await s.localFileServer?.close();
      sessions.delete(s.session_id);
    });
    return {session_id:s.session_id,workspace:s.workspace,target_id:s.rootTargetId,closed_tabs:closedChildTabs,returned_tabs:returnedTabs,returned_to_idle:true,release_error};
  }catch(error){
    s.closing=false; // Keep ownership for a future retry; never reassign on unconfirmed navigation.
    throw error;
  }
}

async function reconcileWorkspaceSessions(workspace){
  for(const s of [...sessions.values()]){
    if(s.workspace!==workspace||s.closing||s.inFlight>0||s.pendingEffects>0)continue;
    // A fresh Session may still be on the WebHelm idle page during a Chrome
    // navigation; the URL is NOT proof its target has been released. Never
    // collect a fresh Session (even when its CDP target looks idle/missing).
    if(!staleSession(s))continue;
    try {await closeSessionOwned(s);}
    catch(error){console.error(JSON.stringify({component:'session-gc',session_id:s.session_id,error:String(error)}));}
  }
}

async function stopSession(sid){
  const s=sessions.get(sid);
  if(!s)throw Error(`unknown session_id: ${sid}`);
  s.closing=true;
  // A timeout does not cancel a queued mutex callback. Fence this stop
  // attempt before it can touch a Session whose close request failed.
  const attempt={valid:true,releaseStarted:false};
  const timeoutMs=Math.max(50,Math.min(90000,Number(process.env.WEBHELM_SESSION_STOP_TIMEOUT_MS)||60000));
  const deadline=performance.now()+timeoutMs;
  try {
    await withinDeadline(s.mutex.run(async()=>{}),timeoutMs,'Session stop drain');
    // Browser effects already dispatched by an expired VM may outlive its
    // mutex. They must settle before an idle Tab can be reassigned.
    while(s.pendingEffects>0){
      const remaining=deadline-performance.now();
      if(remaining<=0)throw new SessionDeadlineError('Session stop effects',timeoutMs);
      await withinDeadline(delay(Math.min(25,remaining)),remaining,'Session stop effects');
    }
    return await withinDeadline(leaseMutex(s.workspace).run(async()=>{
      if(!attempt.valid)throw new SessionDeadlineError('Cancelled Session stop',timeoutMs);
      attempt.releaseStarted=true;
      return closeSessionOwned(s);
    }),Math.max(1,deadline-performance.now()),'Session stop release');
  }catch(error){
    attempt.valid=false;
    if(sessions.get(sid)===s && !attempt.releaseStarted){
      s.closing=false;s.poisoned=true;
    }
    // If physical close already started, keep closing=true until its own
    // success/failure path finishes; otherwise GC could race its navigation.
    throw error;
  }
}

function heartbeatSession(sid){
  const s=sessions.get(sid);
  if(!s||s.closing||s.poisoned)throw Error(`unknown session_id: ${sid} (missing, closing or expired)`);
  s.last_used_at=Date.now();
  return {session_id:sid,alive:true,last_used_at:s.last_used_at};
}

// Applications (Relay, Neo, etc.) provision Workspaces through the daemon IPC,
// never through the agent-facing CLI or its session JavaScript namespace.
async function workspaceOp(req) {
  if (typeof req.name !== 'string' || !req.name.trim()) throw Error('workspace name required');
  if (req.op === 'workspace-create')
    return extensionCall(null,'workspace.create',{name:req.name,poolSize:req.pool_size ?? 8,
      showInMenu:req.show_in_menu});
  if (req.op === 'workspace-configure')
    return extensionCall(null,'workspace.configure',{name:req.name,showInMenu:req.show_in_menu});
  if (req.op === 'workspace-resize')
    return extensionCall(null,'workspace.resize',{name:req.name,poolSize:req.pool_size});
  if (req.op === 'workspace-delete')
    return extensionCall(null,'workspace.delete',{name:req.name,force:Boolean(req.force)});
  throw Error(`unknown workspace operation: ${req.op}`);
}
async function getQueueRegistry() {
  if(queueRegistry) return queueRegistry;
  if(!queueRegistryInit){
    const instance=new PlatformQueueRegistry({
      persistenceRoot:RUNTIME,
      startSession:({url,workspace})=>createSession({url,workspace}),
      stopSession,
      runAction:req=>runPlatform(req,true),
      paused:process.env.WEBHELM_QUEUE_PAUSED==='1',
      logger:entry=>console.error(JSON.stringify({component:'queue-registry',...entry})),
    });
    queueRegistryInit=instance.start().then(()=>{queueRegistry=instance;return instance;}).catch(error=>{
      queueRegistryInit=null;throw error;
    });
  }
  return queueRegistryInit;
}

async function workspaceCapacity(req={}) {
  const name=typeof req.workspace==='string'&&req.workspace.trim()?req.workspace.trim():await defaultWorkspaceName();
  const observedAt=new Date().toISOString();
  try {
    const state=await extensionCall(null,'workspace.status',{name});
    const idle=Array.isArray(state.idleTabIds)?state.idleTabIds.length:
      Number.isInteger(state.idle)?state.idle:null;
    const leased=Array.isArray(state.leasedTabIds)?state.leasedTabIds.length:
      Number.isInteger(state.leased)?state.leased:null;
    const poolSize=Number.isInteger(state.poolSize)?state.poolSize:null;
    const maximum=Number.isInteger(state.maxCapacity)?state.maxCapacity:poolSize;
    const available=maximum!==null&&leased!==null?Math.max(0,maximum-leased):null;
    return {name,poolSize,idle,leased,available,observedAt,reason:null};
  } catch(error) {
    return {name,poolSize:null,idle:null,leased:null,available:null,
      observedAt,reason:`WebHelm capacity unavailable: ${error.message}`};
  }
}

// The popup never runs commands. The daemon is the only actor that consumes
// Extension control requests, over the already-authenticated CDP channel.
let controlPollActive = false;
let adViewAck=[];
function visibleSessions() {
  return [...sessions.values()].map(s => ({
    session_id:s.session_id,workspace:s.workspace,last_used_at:s.last_used_at,
    tabId:s.leasedTabs.get(s.targetId) ?? s.leasedTabs.get(s.rootTargetId) ?? null,
    tabIds:[...s.leasedTabs.values()],
  }));
}
async function pollExtensionControl() {
  if (controlPollActive || shuttingDown || actionsActivating || process.env.WEBHELM_NO_PROFILE_EXTENSION_PROBE === '1') return;
  controlPollActive = true;
  try {
    // Extension records are authoritative only on successful contact. A
    // temporary RPC failure must never close user-owned browser sessions.
    const designSessionIds=await extensionCall(null,'workspace.control.design.sessions').catch(error=>{
      console.warn(`WebHelm Design Mode status unavailable: ${error.message}`);
      return null;
    });
    if (Array.isArray(designSessionIds)) {
      for (const id of designSessionIds) {
        try { heartbeatSession(id); } catch { /* Session already ended */ }
      }
      for (const s of endedDesignSessions(sessions.values(),designSessionIds)) {
        try { await stopSession(s.session_id); }
        catch(error){console.warn(`WebHelm Design Mode release failed for ${s.session_id}: ${error.message}`);}
      }
    }
    const pendingAction = await extensionCall(null,'workspace.control.poll',{sessions:visibleSessions(),queue:(await getQueueRegistry()).list().items});
    try{
      const stats=installationStats();
      const events=await extensionCall(null,'ads.collect',{installationId:stats.adIdentity(),ack:adViewAck});
      adViewAck=stats.recordAdViews(Array.isArray(events)?events:[]);
    }catch{/* Local ad analytics cannot interfere with control. */}
    if (!pendingAction) return;
    const {id,action,sessionId} = pendingAction;
    // Keep the status panel fresh while a lengthy Session stop waits for
    // browser navigation or an in-flight task.
    const controlHeartbeat=setInterval(()=>{
      extensionCall(null,'workspace.control.heartbeat',{sessions:visibleSessions(),queue:queueRegistry?.list().items||[]})
        .catch(error=>console.warn(`WebHelm control heartbeat: ${error.message}`));
    },3000);
    let response;
    try {
      if (action === 'stop-all') {
        response = await stopAllSessions();
      } else if (action === 'stop-workspace') {
        response = await stopWorkspaceSessions(pendingAction.workspace);
      } else if (action === 'stop') {
        response = {ok:true,stopped:await stopSession(sessionId)};
      } else if (action === 'actions-catalog') {
        const local=listActionCatalog();
        const results=await Promise.allSettled([listRegistryCatalog(),listPublicCatalog()]);
        const packs=localPlatformCatalog(),registryErrors=[];
        for(const [index,result] of results.entries()){
          const registry=index===0?'Official':'Public';
          if(result.status==='fulfilled'){packs.push(...result.value.packs.map(p=>({...p,registry})));registryErrors.push(...result.value.errors.map(e=>({...e,error:registry+': '+e.error})))}
          else registryErrors.push({error:registry+': '+result.reason.message});
        }
        for(const [registry,installed] of [['Official',installedRegistryCatalog()],['Public',installedPublicCatalog()]]){
          for(const pack of installed)if(!packs.some(p=>p.registry===registry&&p.slug===pack.slug))packs.push({...pack,registry});
        }
        response={ok:true,data:{...local,packs,registryErrors}};
      } else if(action==='pack-install'){
        if(pendingAction.registry==='Public'){
          if(sessions.size||pendingSessionStarts||pendingLeaseTabIds.size||queueRegistry?.activeCount()||queueRegistry?.list().items.length)throw Error('Finish active Sessions and queued work before installing Actions');
          actionsActivating=true;queueRegistry?.setPaused(true);
          try{
            response={ok:true,data:await installPublicPack(pendingAction.slug,pendingAction.version,{platform:pendingAction.platform})};
            await queueRegistry?.refresh();
          }finally{actionsActivating=false;if(!shuttingDown&&!upgradePending&&process.env.WEBHELM_QUEUE_PAUSED!=='1')queueRegistry?.setPaused(false)}
        }
        else if(pendingAction.registry==='Official'){
          if(pendingAction.platform){
            if(sessions.size||pendingSessionStarts||pendingLeaseTabIds.size||queueRegistry?.activeCount()||queueRegistry?.list().items.length)throw Error('Finish active Sessions and queued work before installing Actions');
            actionsActivating=true;queueRegistry?.setPaused(true);
            try{
              response={ok:true,data:await installOfficialPlatform(pendingAction.slug,pendingAction.version,pendingAction.platform)};
              await queueRegistry?.refresh();
            }finally{actionsActivating=false;if(!shuttingDown&&!upgradePending&&process.env.WEBHELM_QUEUE_PAUSED!=='1')queueRegistry?.setPaused(false)}
          }else response={ok:true,data:await installMarketplacePack(pendingAction.slug,pendingAction.version)};
        }
        else throw Error('Unknown registry');
      } else if(action==='pack-remove'){
        // Downloaded removal preserves cached files. Only explicit Local removal
        // deletes its own directory. Never mutate during active work.
        if(sessions.size||pendingSessionStarts||pendingLeaseTabIds.size||queueRegistry?.activeCount()||queueRegistry?.list().items.length)throw Error('Finish active Sessions and queued work before removing Actions');
        actionsActivating=true;queueRegistry?.setPaused(true);
        try{
          const data=pendingAction.registry==='Official'?removeRegistryPack(pendingAction.slug,{platform:pendingAction.platform}):pendingAction.registry==='Public'?removePublicPack(pendingAction.slug,{platform:pendingAction.platform}):pendingAction.registry==='Local'&&pendingAction.slug===pendingAction.platform?removeLocalPlatform(pendingAction.platform):null;
          if(!data)throw Error('Unknown registry');
          await queueRegistry?.refresh();
          response={ok:true,data};
        }finally{actionsActivating=false;if(!shuttingDown&&!upgradePending&&process.env.WEBHELM_QUEUE_PAUSED!=='1')queueRegistry?.setPaused(false)}
      } else if (action === 'stats-status') {
        response={ok:true,data:installationStats().status()};
      } else if (action === 'stats-ads-enable' || action === 'stats-ads-disable') {
        response={ok:true,data:installationStats().setAdsEnabled(action==='stats-ads-enable')};
        if(action==='stats-ads-disable'){adViewAck=[];await extensionCall(null,'ads.collect',{installationId:null,ack:[]}).catch(()=>{})}
      } else if (action === 'stats-enable' || action === 'stats-disable') {
        response={ok:true,data:installationStats().setEnabled(action==='stats-enable')};
        if(action==='stats-enable')syncInstallationStats();
      } else if (action === 'credits-status') {
        response={ok:true,data:localCredits().status()};
      } else if (action === 'credits-topup') {
        response={ok:true,data:await localCredits().topup(pendingAction.cents)};
      } else if (action === 'credits-refresh') {
        response={ok:true,data:await localCredits().refresh()};
      } else if (action === 'queue-cancel') {
        response = (await getQueueRegistry()).cancel(pendingAction.queueId);
      } else {
        throw Error('Unknown extension control action');
      }
    } catch(error) {
      response = {ok:false,error:String(error?.message||error)};
    } finally {
      clearInterval(controlHeartbeat);
    }
    await extensionCall(null,'workspace.control.complete',{id,response});
    await extensionCall(null,'workspace.control.poll',{sessions:visibleSessions(),queue:queueRegistry?.list().items||[]});
  } catch(error) {
    console.warn(`WebHelm extension control sync failed: ${error.message}`);
  } finally {
    controlPollActive = false;
  }
}
function stopWorkspaceSessions(workspace) {
  return stopMatchingSessions(sessions, session => session.workspace === workspace, stopSession);
}
function stopAllSessions() {
  return stopMatchingSessions(sessions, () => true, stopSession);
}

/** Emit one canonical machine-readable action receipt as the final stdout line. */
export function actionOutput(logs, value) {
  const entries=Array.isArray(logs)?logs:[];
  const receipt=value===undefined?null:JSON.stringify(value);
  const output=receipt!==null&&entries.at(-1)!==receipt?[...entries,receipt]:entries;
  return output.join('\n').slice(-40000);
}

async function runPlatform(req,automatic=false,onResult=null,keepAlive=false) {
  const platform=req.platform, action=req.action, config=req.config || {};
  const auto=Boolean(req.auto_session);
  const started=auto ? await createSession({url:req.url,workspace:req.workspace}) : {session_id:req.session_id};
  const sid=started.session_id;
  if (!sid) throw Error('platform run requires a session_id or auto_session');
  const session=sessions.get(sid);
  if (!session || session.poisoned || session.closing) throw Error(`unknown session_id: ${sid}`);
  let result, cleanup;
  session.inFlight++;
  try {
    result=await session.mutex.run(async()=>{
      if(session.poisoned||session.closing)throw Error('Session expired while waiting for platform action');
      const logs=[];
      let reservation;
      try {
        const resolved=automatic?resolveAutomaticAction(platform,action):resolveAction(platform,action);
        validateConfig(platform,action,config,resolved.manifest);
        const credits=resolved.credits;
        const heartbeat=keepAlive||resolved.name.toLowerCase()==='heartbeat';
        if(heartbeat&&credits!==0)throw Error('Heartbeat Actions must be free');
        if(!heartbeat)reservation=localCredits().reserve(platform,resolved.name,credits);
        const helpers=await makeExtendedHelpers(session);
        const actionTimeoutMs=Math.max(50,Math.min(300000,Number(process.env.WEBHELM_PLATFORM_TIMEOUT_MS)||180000));
        if(!heartbeat)try{installationStats().record(resolved,platform)}catch{/* Statistics never block an Action. */}
        const value=await withinDeadline(Promise.resolve().then(()=>invokePlatformAction(platform,action,{
          helpers, config,resolved,
          log:(...items)=>logs.push(items.map(v=>typeof v==='string'?v:JSON.stringify(v)).join(' ')),
        })),actionTimeoutMs,'Platform action');
        // Keep the legacy stdout JSON receipt for NeoY/Relay callers, while
        // retaining the structured `value` for new integrations. Do not print
        // a duplicate receipt if the Action already logged its JSON result.
        const success=actionSucceeded(value,req.success,credits);
        const payment=heartbeat?{charged:0,balance:localCredits().status().balance}:localCredits().settle(reservation,success);
        // Optional internal observer runs while the Action's page is still leased.
        if(onResult) try { await onResult(helpers,value); } catch {}
        return {ok:true,stdout:actionOutput(logs,value),stderr:'',value,credits:payment};
      } catch(error) {
        if(error instanceof SessionDeadlineError)session.poisoned=true;
        if(reservation)try{localCredits().settle(reservation,false)}catch(settlement){console.warn('Local credits settlement requires review: '+settlement.message)}
        return {ok:false,stdout:logs.join('\n').slice(-40000),stderr:'',error:`${error.name}: ${error.message}`};
      }
    });
  } finally {
    session.inFlight--;session.last_used_at=Date.now();
    cleanup=auto ? await stopSession(sid).catch(e=>({session_id:sid,release_error:e.message})) : {caller_owned_session:true};
  }
  result.cleanup=cleanup;
  // Action completion/receipt semantics belong to the Platform, not this runner.
  if (result.ok && result.value && typeof result.value==='object' && !Array.isArray(result.value)) {
    const {ok,cleanup,credits,...fields}=result.value;
    Object.assign(result,fields);
  }
  return {platform,action,workspace_supported:started.workspace_supported??null,
    session_mode:auto?'auto_session_no_self_heal':'caller_owned_self_heal_capable',
    self_heal_capable:!auto,result};
}

const siteKeepalive = createSiteKeepaliveScheduler({
  listSites:() => extensionCall(null,'workspace.control.site.list'),
  report:result => extensionCall(null,'workspace.control.site.report',result),
  canRun:async() => {
    if (shuttingDown || upgradePending || actionsActivating) return false; // Low priority: use idle browser capacity only.
    const capacity=await workspaceCapacity();
    return Number.isInteger(capacity.available) && capacity.available > 0;
  },
  recover:async sid => {
    const session=sessions.get(sid);
    if (!session) return true;
    if (session.closing) return false;
    await stopSession(sid);
    return !sessions.has(sid);
  },
  run:async plan => {
    if(resolveAutomaticAction(plan.platform,plan.action).credits>0)throw Error('Paid Action cannot be used as an automatic heartbeat');
    let title='';
    const outcome=await runPlatform({platform:plan.platform,action:plan.action,
      url:plan.url,auto_session:true,config:{}},true,async(helpers,value)=>{
        if(value?.status==='alive') title=heartbeatPageTitle(await helpers.page_info(),plan.site.id);
      },true);
    if (outcome.result.cleanup?.release_error) return {status:'release_error',releaseSessionId:outcome.result.cleanup.session_id};
    if (!outcome.result.ok) throw Error('Platform heartbeat action failed');
    return {...outcome.result.value,title};
  },
});

export async function handle(req){
  if(actionsActivating && !['ping','list','queue-list'].includes(req.op))throw Error('Official Actions are updating; retry request');
  if(upgradePending && !['ping','upgrade-release','upgrade-commit',
    'queue-enqueue','queue-list','queue-cancel'].includes(req.op))
    throw Error('WebHelm Runtime upgrade in progress; retry request');
  switch(req.op){
  case'upgrade-prepare':return prepareUpgrade();
  case'upgrade-release':releaseUpgrade();return {ok:true,released:true};
  case'upgrade-commit':{
    if(!upgradePending)throw Error('Runtime upgrade has not been prepared');
    clearTimeout(upgradeTimeout);upgradeTimeout=null;
    setTimeout(()=>process.kill(process.pid,'SIGTERM'),150).unref();
    return {ok:true,stopping:true,pid:process.pid};
  }
  case'ping':return {ok:true,pid:process.pid,version:PACKAGE_VERSION,queue_paused:process.env.WEBHELM_QUEUE_PAUSED==='1',session_count:sessions.size,managed_chrome:managedChrome||{profile_dir:PROFILE_DIR, endpoint:process.env.WEBHELM_CDP_URL||'http://127.0.0.1:9222',reused:true},chrome_guard:managedChromeGuard.status()};case'guard-check':{let status=await managedChromeGuard.tick();for(let retry=0;retry<6 && status.status!=='healthy' && !status.skipped;retry++){await delay(800);status=await managedChromeGuard.tick();}if(status.status!=='healthy' && !status.skipped)throw Error(`WebHelm Chrome health degraded: ${status.error||status.status}`);return {ok:true,chrome_guard:status};}case'heartbeat':return heartbeatSession(req.session_id);case'list':return {session_count:sessions.size,sessions:[...sessions.values()].map(s=>({session_id:s.session_id,workspace:s.workspace,target_id:s.targetId,last_used_at:s.last_used_at}))};case'start-local-file':if(typeof req.file!=='string')throw Error('--file required');return createSession(req);case'start':return createSession(req);case'exec':return execute(req);case'stop':return stopSession(req.session_id);case'stop-all':return stopAllSessions();case'stop-workspace':{if(typeof req.workspace!=='string'||!req.workspace.trim())throw Error('workspace required');return stopWorkspaceSessions(req.workspace)}case'capacity':return workspaceCapacity(req);case'workspace-create':case'workspace-configure':case'workspace-resize':case'workspace-delete':return workspaceOp(req);case'queue-enqueue':return (await getQueueRegistry()).enqueue(req);case'queue-list':return (await getQueueRegistry()).list();case'queue-cancel':return (await getQueueRegistry()).cancel(req.queue_id);case'design-start-local-file':if(typeof req.file!=='string')throw Error('--file required');return startDesignMode(req);case'design-start':return startDesignMode(req);case'design-attach':return attachDesignMode(req.session_id);case'design-stop':return stopDesignMode(req.session_id);case'design-status':return designStatus();case'demo':return demoRequest(req);case'stats-status':return installationStats().status();case'stats-settings':{if(typeof req.enabled!=='boolean')throw Error('Expected boolean statistics setting');const stats=installationStats();stats.setEnabled(req.enabled);const result=stats.setAdsEnabled(req.enabled);if(!req.enabled){adViewAck=[];await extensionCall(null,'ads.collect',{installationId:null,ack:[]}).catch(()=>{})}else syncInstallationStats();return result}case'credits-status':return localCredits().status();case'credits-topup':return localCredits().topup(req.cents);case'credits-refresh':return localCredits().refresh();case'credits-import':return localCredits().importReceipt(req.receipt);case'platform-run':return runPlatform(req);default:throw Error(`unknown op: ${req.op}`)}}
export function serve(conn) {
  let buffer = '', dispatched = false;
  conn.on('error',()=>{ /* A disconnected client must not crash the daemon. */ });
  conn.setEncoding('utf8');
  conn.on('data', async (chunk) => {
    if(dispatched)return;
    buffer += chunk;
    if(buffer.length>8_000_000){
      dispatched=true;
      if(!conn.destroyed)conn.end(JSON.stringify({error:'WebHelm IPC request too large'})+'\n');
      return;
    }
    const newline = buffer.indexOf('\n');
    if (newline < 0 || dispatched) return;
    dispatched=true;
    const raw = buffer.slice(0, newline);
    activeRequests++;
    try {
      const reply = await handle(JSON.parse(raw));
      if(!conn.destroyed)conn.end(JSON.stringify(reply) + '\n');
    } catch (error) {
      if(!conn.destroyed)conn.end(JSON.stringify({ error: `${error.name}: ${error.message}` }) + '\n');
    } finally { activeRequests--; }
  });
}

function syncInstallationStats(){
 if(shuttingDown)return;
 try{installationStats().tick().catch(()=>{})}catch{/* Offline or unavailable stats cannot affect Runtime. */}
}

async function main(){fs.mkdirSync(RUNTIME,{recursive:true,mode:0o700});let lockfd;try{lockfd=fs.openSync(LOCK,'wx',0o600);fs.writeFileSync(lockfd,String(process.pid))}catch{throw Error(`Node pilot lock exists: ${LOCK}`)}if(fs.existsSync(SOCKET)){try{const c=net.createConnection(SOCKET);await new Promise((res,rej)=>{c.once('connect',res);c.once('error',rej)});c.destroy();fs.closeSync(lockfd);fs.unlinkSync(LOCK);throw Error(`Node daemon socket already active: ${SOCKET}`)}catch(e){if(e.message.includes('already active'))throw e;fs.unlinkSync(SOCKET)}}socket=net.createServer(serve);await new Promise((res,rej)=>socket.listen(SOCKET,res).once('error',rej));fs.chmodSync(SOCKET,0o600);connectBrowser().catch(()=>{});managedChromeGuard.start();await getQueueRegistry();
  const officialUpdater=createOfficialActionsUpdater({
    canActivate:()=>!shuttingDown&&!upgradePending&&!actionsActivating&&!activeRequests&&!sessions.size&&!pendingSessionStarts&&!pendingLeaseTabIds.size&&!controlPollActive&&!(queueRegistry?.activeCount()||0),
    beginActivation:()=>{actionsActivating=true;queueRegistry?.setPaused(true)},
    endActivation:async()=>{try{await queueRegistry?.refresh()}finally{actionsActivating=false;if(!shuttingDown&&!upgradePending&&process.env.WEBHELM_QUEUE_PAUSED!=='1')queueRegistry?.setPaused(false)}},
    log:event=>console.log(JSON.stringify({component:'official-actions-update',...event})),
  });
  // Check immediately on daemon startup, then check availability every minute.
  // Successful remote checks are throttled to five minutes by the updater.
  const statsTimer=setInterval(syncInstallationStats,Math.min(STATS_INTERVAL_MS,60000));
  syncInstallationStats();
  const actionsTimer=setInterval(()=>officialUpdater.tick().catch(()=>{}),60000);
  officialUpdater.tick().catch(()=>{});
  const controlTimer=setInterval(()=>pollExtensionControl(),3000);
  const siteTimer=setInterval(()=>siteKeepalive.tick().catch(e=>console.warn(`WebHelm site keep-alive: ${e.message}`)),Math.max(1000,Number(process.env.WEBHELM_SITE_HEARTBEAT_POLL_MS)||30000));
  pollExtensionControl().catch(()=>{});
  siteKeepalive.tick().catch(()=>{});
  const cleanup=async()=>{if(shuttingDown)return;shuttingDown=true;clearInterval(controlTimer);clearInterval(siteTimer);clearInterval(actionsTimer);clearInterval(statsTimer);managedChromeGuard.stop();if(queueRegistry)await queueRegistry.shutdown().catch(()=>{});await handle({op:'stop-all'}).catch(()=>{});socket?.close();try{if(fs.existsSync(SOCKET))fs.unlinkSync(SOCKET)}catch{}try{fs.closeSync(lockfd);fs.unlinkSync(LOCK)}catch{}process.exit(0)};process.on('SIGTERM',cleanup);process.on('SIGINT',cleanup)}
// IPC duration is independent of the daemon's JS/Action execution timeout.
// A wedged daemon can no longer strand CLI processes indefinitely.
export function ipcTimeoutMs(op) {
  const override=Number(process.env.WEBHELM_IPC_TIMEOUT_MS);
  if(Number.isFinite(override) && override>0)
    return Math.max(50,Math.min(300000,override));
  return ({ping:5000,heartbeat:15000,list:15000,capacity:30000,
    stop:90000,'stop-all':120000,'stop-workspace':120000,
    exec:45000,'platform-run':240000,start:90000,'start-local-file':90000,'design-start-local-file':90000}[op] || 60000);
}
async function request(payload,ensure=true){
  if(ensure)await ensureDaemon();
  return new Promise((resolve,reject)=>{
    const conn=net.createConnection(SOCKET);
    const op=payload?.op||'unknown';
    let data='',settled=false,deadlineTimer;
    const finish=(error,result)=>{
      if(settled)return;
      settled=true;
      clearTimeout(deadlineTimer);
      conn.destroy();
      if(error)reject(error);
      else resolve(result);
    };
    conn.setEncoding('utf8');
    deadlineTimer=setTimeout(()=>finish(Error('WebHelm IPC '+op+' timed out')),ipcTimeoutMs(op));
    conn.on('connect',()=>conn.write(JSON.stringify(payload)+'\n'));
    conn.on('data',chunk=>{
      data+=chunk;
      if(data.length>8_000_000)return finish(Error('WebHelm IPC response too large'));
      const newline=data.indexOf('\n');
      if(newline<0)return;
      try{
        const result=JSON.parse(data.slice(0,newline));
        result.error?finish(Error(String(result.error))):finish(null,result);
      }catch(error){finish(error)}
    });
    conn.on('end',()=>{if(!settled)finish(Error('WebHelm IPC '+op+' closed without response'))});
    conn.on('error',error=>finish(error));
  });
}
export async function ensureDaemon(){try{const p=await request({op:'ping'},false);if(p.ok)return p}catch{}if(!process.env.WEBHELM_CDP_URL)assertProfileConsistency();fs.mkdirSync(RUNTIME,{recursive:true,mode:0o700});if(fs.existsSync(LOCK)){let owner=0;try{owner=Number(fs.readFileSync(LOCK,'utf8').trim())}catch{};let alive=false;if(owner>0)try{process.kill(owner,0);alive=true}catch{};if(alive)throw Error(`daemon owner lock exists but socket is unreachable; refusing duplicate startup (${LOCK})`);fs.unlinkSync(LOCK)}const child=await import('node:child_process');const log=fs.openSync(path.join(RUNTIME,'session-node.log'),'a');child.spawn(process.execPath,[fileURLToPath(import.meta.url),'daemon'],{detached:true,stdio:['ignore',log,log],env:process.env}).unref();for(let i=0;i<100;i++){await delay(100);try{const p=await request({op:'ping'},false);if(p.ok)return p}catch{}}throw Error(`WebHelm Node daemon did not start; see ${path.join(RUNTIME,'session-node.log')}`)}
if(process.argv[2]==='daemon')main().catch(e=>{console.error(e);process.exit(1)});
export {request,SOCKET,RUNTIME};
