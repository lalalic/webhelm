// An isolated daemon per engine. No installed profile, account, Actions or socket.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import assert from 'node:assert/strict';
export async function poll(fn,label,ms=20000){
 const end=Date.now()+ms;let last;
 while(Date.now()<end){try{const r=await fn();if(r)return r;}catch(e){last=e.message}await sleep(100);}
 throw Error('Timed out: '+label+(last?': '+last:''));
}
export function ipc(socket,request,timeout=35000){
 return new Promise((resolve,reject)=>{
  const c=net.createConnection(socket);let data='',finished=false;
  const timer=setTimeout(()=>finish(Error('IPC timeout: '+request.op)),timeout);
  function finish(error,result){if(finished)return;finished=true;clearTimeout(timer);c.destroy();if(error)reject(error);else resolve(result);}
  c.setEncoding('utf8');c.on('connect',()=>c.write(JSON.stringify(request)+'\n'));
  c.on('data',chunk=>{data+=chunk;if(data.length>8_000_000)return finish(Error('IPC response too large'));if(data.includes('\n')){try{finish(null,JSON.parse(data.split('\n')[0]));}catch(e){finish(e);}}});
  c.on('error',e=>finish(e));c.on('end',()=>finish(Error('IPC ended without response')));
 });
}
async function stop(child){
 if(!child||child.exitCode!==null||child.signalCode!==null)return;
 const done=once(child,'exit');child.kill('SIGTERM');
 const exited=await Promise.race([done.then(()=>true),sleep(15000,undefined,{ref:false}).then(()=>false)]);
 if(!exited){child.kill('SIGKILL');await done;}
}
async function launchNodeChrome(repo,chrome,root,env,fd){
 const {stageExtension,EXTENSION_ID}=await import(pathToFileURL(path.join(repo,'runtime/extension-manager.mjs')));
 const {chromeMajor,chromeLaunchArgs}=await import(pathToFileURL(path.join(repo,'runtime/chrome.mjs')));
 const extension=stageExtension(path.join(root,'extension')),major=chromeMajor(chrome);
 const profile=path.join(root,'chrome');
 const child=spawn(chrome,[...chromeLaunchArgs(profile,0,extension.path,major).slice(0,-1),'--headless=new','--disable-gpu','--password-store=basic','--use-mock-keychain','about:blank'],{stdio:['ignore',fd,fd]});
 try{
  const port=await poll(()=>Number(fs.readFileSync(path.join(profile,'DevToolsActivePort'),'utf8').split('\n')[0]),'fixture Chrome CDP');
  const endpoint='http://127.0.0.1:'+port;
  if(major>138){
   const info=await (await fetch(endpoint+'/json/version')).json(),ws=new WebSocket(info.webSocketDebuggerUrl);
   await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
   try{
    const result=await new Promise((resolve,reject)=>{
     const timer=setTimeout(()=>reject(Error('Extension load timeout')),10000);
     ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id!==1)return;clearTimeout(timer);m.error?reject(Error(m.error.message)):resolve(m.result);});
     ws.send(JSON.stringify({id:1,method:'Extensions.loadUnpacked',params:{path:extension.path}}));
    });
    assert.equal(result.id,EXTENSION_ID);
   }finally{ws.close();}
  }
  env.WEBHELM_CDP_URL=endpoint;env.WEBHELM_EXTENSION_HOME=extension.path;
  return child;
 }catch(e){await stop(child);throw e;}
}
export async function withEngine({engine,repo,rustBin,chrome,fixture},fn){
 // Short path for macOS Unix sockets. Fixture root must not be a symlink.
 const root=fs.mkdtempSync('/tmp/wh-contract-'),runtime=path.join(root,'r'),socket=path.join(runtime,'session-node.sock');
 const config=path.join(root,'config'),local=path.join(root,'local'),platforms=path.join(root,'platforms'),home=path.join(root,'home');
 for(const p of [config,local,home])fs.mkdirSync(p,{mode:0o700});
 fs.cpSync(fixture,platforms,{recursive:true});
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('WEBHELM_')&&!k.startsWith('BROWSER_WORKSPACE_')&&!['BU_CDP_URL','NODE_OPTIONS'].includes(k)));
 Object.assign(env,{HOME:home,WEBHELM_CONFIG_ROOT:config,WEBHELM_LOCAL_ROOT:local,WEBHELM_ACTIONS_HOME:local,
  WEBHELM_RUNTIME_DIR:runtime,WEBHELM_SOCKET:socket,WEBHELM_LOCK:path.join(runtime,'session-node.lock'),
  WEBHELM_PLATFORM_DIR:platforms,WEBHELM_PACKS_HOME:path.join(root,'packs'),WEBHELM_STATS_DISABLED:'1',
  WEBHELM_CHROME_PATH:chrome,WEBHELM_MANAGED_BOOTSTRAP:'1',WEBHELM_MANAGED_HEADLESS:'1',
  WEBHELM_SITE_HEARTBEAT_POLL_MS:'600000'});
 const log=path.join(root,'daemon.log'),fd=fs.openSync(log,'a');
 let child,browser;
 try{
  if(engine==='rust'){
   // The isolated Rust daemon owns Chrome, worker, and local fixture policy.
   // Keep the Rust service's isolated settings/queue layout intact.
   child=spawn(rustBin,['--isolated','--runtime-dir',runtime,'--repo-root',repo,'--node',process.execPath,'--chrome',chrome,'--platforms-root',platforms],{env,stdio:['ignore',fd,fd]});
  }else{
   fs.mkdirSync(runtime,{mode:0o700});
   browser=await launchNodeChrome(repo,chrome,root,env,fd);
   child=spawn(process.execPath,[path.join(repo,'runtime/node-daemon.mjs'),'daemon'],{env,stdio:['ignore',fd,fd]});
  }
  const call=req=>ipc(socket,req);
  const ping=await poll(async()=>{
   if(child.exitCode!==null)throw Error('Daemon exited: '+child.exitCode);
   const r=await call({op:'ping'});
   if(r.ok&&r.implementation===(engine==='rust'?'rust-development':'node'))return r;
  },engine+' IPC ready',30000);
  if(engine==='node')await poll(async()=>{
   const r=await call({op:'workspace-create',name:'WebHelm',pool_size:1,block_runtime_restart:true});
   if(r.error)throw Error(r.error);
   return true;
  },'initialize Node fixture Workspace');
  await poll(async()=>{const r=await call({op:'capacity',workspace:'WebHelm'});if(r.reason)throw Error(r.reason);return Number.isInteger(r.available)&&r.available>0;},engine+' workspace ready',30000);
  const resize=await call({op:'workspace-resize',name:'WebHelm',pool_size:1});
  if(resize.error)throw Error(resize.error);
  const capacity=await call({op:'capacity',workspace:'WebHelm'});
  assert.equal(capacity.poolSize,1,'identical one-tab fixture pool');

  return await fn({engine,root,runtime,repo,platforms,call,ping,env});
 }catch(e){console.error(engine+' harness error:',e.message,fs.readFileSync(log,'utf8').slice(-4000));throw e;}
 finally{
  await stop(child);
  await stop(browser);
  fs.closeSync(fd);fs.rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:100});
 }
}
