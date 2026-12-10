import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

// The public extension broker is deliberately separate from the private
// Runtime CDP transport. Browser-wide or ownership-changing commands are
// forbidden even when Chrome would accept them on a page attachment.
const forbiddenDomains = new Set([
  'Target','Browser','ServiceWorker','Storage','Fetch','Security','Extensions',
  'SystemInfo','IO','Tracing','Debugger','Runtime','Input','Emulation','DOMStorage',
]);
const allowedMethods = new Set([
  'Page.getLayoutMetrics','Page.getNavigationHistory','Performance.getMetrics',
  'DOM.getDocument','DOM.describeNode','DOM.getBoxModel','DOM.getOuterHTML',
  'DOM.querySelector','DOM.querySelectorAll','Accessibility.getFullAXTree',
]);
const forbiddenMethods = new Set([
  'Page.navigate','Page.close','Page.bringToFront','Page.setWebLifecycleState',
  'Page.addScriptToEvaluateOnNewDocument','Page.removeScriptToEvaluateOnNewDocument',
  'DOM.setFileInputFiles','Network.getResponseBody','Network.getRequestPostData',
  'Network.getCookies','Network.getAllCookies','Network.setCookie','Network.setCookies',
  'Network.setExtraHTTPHeaders','Network.setBlockedURLs',
]);
export function validateExtensionCommand(method,params={}){
  if(typeof method!=='string'||forbiddenDomains.has(method.split('.')[0])||
     forbiddenMethods.has(method)||!allowedMethods.has(method))
    throw Error('WebHelm extension CDP command prohibited');
  if(!params||typeof params!=='object'||Array.isArray(params))
    throw Error('CDP parameters must be an object');
  for(const key of ['targetId','sessionId','browserContextId','objectId','backendNodeId','executionContextId','frameId'])
    if(Object.hasOwn(params,key))throw Error('CDP target/context override prohibited');
  return method;
}

// Only bounded diagnostics, never headers, request payloads, bodies, full
// URLs or credentials. Request IDs are opaque and scoped by the Runtime.
export function diagnosticEvent(method,p={}){
  const finite=v=>Number.isFinite(v)?v:undefined;
  const str=v=>typeof v==='string'?v.slice(0,120):undefined;
  if(method==='Network.requestWillBeSent')return {requestId:str(p.requestId),
    type:str(p.type),method:str(p.request?.method),timestamp:finite(p.timestamp)};
  if(method==='Network.responseReceived')return {requestId:str(p.requestId),
    type:str(p.type),status:finite(p.response?.status),mimeType:str(p.response?.mimeType),timestamp:finite(p.timestamp)};
  if(method==='Network.loadingFailed')return {requestId:str(p.requestId),
    type:str(p.type),canceled:!!p.canceled,timestamp:finite(p.timestamp)};
  if(method==='Network.loadingFinished')return {requestId:str(p.requestId),
    encodedDataLength:finite(p.encodedDataLength),timestamp:finite(p.timestamp)};
  if(method==='Page.loadEventFired'||method==='Page.domContentEventFired')
    return {timestamp:finite(p.timestamp)};
  if(method==='Runtime.exceptionThrown')return {timestamp:finite(p.timestamp)};
  return null;
}

// These are explicitly installed local, trusted JavaScript modules, not
// downloaded site scripts. Node modules themselves are not a security
// sandbox; the broker enforces WebHelm rules on all supplied capabilities.
export async function loadUserHelpers(dir,builtins,broker){
  if(!fs.existsSync(dir))return {};
  const result=Object.create(null);
  for(const entry of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
    if(!entry.isFile()||!/^[_a-z][a-z0-9_-]*\.mjs$/.test(entry.name))continue;
    const file=path.join(dir,entry.name), stat=fs.statSync(file);
    const module=await import(pathToFileURL(file).href+'?mtime='+stat.mtimeMs+'-'+stat.size);
    const def=module.default;
    if(!def||!/^[_a-z][a-z0-9_]*$/.test(def.name)||typeof def.execute!=='function'||
       typeof def.name!=='string'||def.name in builtins||def.name in result||
       ['__proto__','prototype','constructor','helpers','action','console','session_id','globalThis','process','require'].includes(def.name))
      throw Error('Invalid or conflicting user helper: '+entry.name);
    result[def.name]=(...args)=>broker(def.execute,args);
  }
  return result;
}
