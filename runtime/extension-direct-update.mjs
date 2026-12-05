// Independent Extension maintenance CDP transport. Never opens or navigates
// browser tabs, stops Runtime or alters Chrome's selected window.
import {setTimeout as sleep} from 'node:timers/promises';
const PREFIX='chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/';

async function connect(endpoint){
 const url=new URL(endpoint);
 if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port)
  throw Error('Extension update requires a managed loopback Chrome endpoint');
 const meta=await (await fetch(url.origin+'/json/version',{signal:AbortSignal.timeout(2500)})).json();
 const wsurl=new URL(meta.webSocketDebuggerUrl);
 if(wsurl.protocol!=='ws:'||wsurl.hostname!==url.hostname||wsurl.port!==url.port)
  throw Error('Chrome debugger identity mismatch');
 const ws=new WebSocket(wsurl);
 await Promise.race([
  new Promise((resolve,reject)=>{
   ws.addEventListener('open',resolve,{once:true});
   ws.addEventListener('error',reject,{once:true});
  }),
  sleep(3000).then(()=>{throw Error('Chrome debugger connection timeout')})
 ]);
 let id=0;
 const pending=new Map();
 ws.addEventListener('message',event=>{
  const data=JSON.parse(event.data),p=pending.get(data.id);
  if(!p)return;
  pending.delete(data.id);clearTimeout(p.timer);
  data.error?p.reject(Error(data.error.message)):p.resolve(data.result);
 });
 const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{
  const serial=++id;
  const timer=setTimeout(()=>{pending.delete(serial);reject(Error('CDP timeout: '+method))},6000);
  pending.set(serial,{resolve,reject,timer});
  ws.send(JSON.stringify({id:serial,method,params,...(sessionId?{sessionId}:{})}));
 });
 async function evaluate(expression){
  let targets=(await send('Target.getTargets')).targetInfos;
  let worker=targets.find(t=>t.type==='service_worker'&&t.url?.startsWith(PREFIX));
  if(!worker){
   await send('ServiceWorker.startWorker',{scopeURL:PREFIX});
   targets=(await send('Target.getTargets')).targetInfos;
   worker=targets.find(t=>t.type==='service_worker'&&t.url?.startsWith(PREFIX));
  }
  if(!worker)throw Error('WebHelm Extension worker unavailable');
  const attached=await send('Target.attachToTarget',{targetId:worker.targetId,flatten:true});
  try{
   const result=await send('Runtime.evaluate',{
    expression,returnByValue:true,awaitPromise:true,
   },attached.sessionId);
   if(result.exceptionDetails)throw Error('Extension worker evaluation failed: '+JSON.stringify(result.exceptionDetails));
   return result.result?.value;
  }finally{
   await send('Target.detachFromTarget',{sessionId:attached.sessionId}).catch(()=>{});
  }
 }
 return {evaluate,close:()=>ws.close()};
}
export async function installedVersion(endpoint){
 const c=await connect(endpoint);
 try{return await c.evaluate('chrome.runtime.getManifest().version')}
 finally{c.close()}
}
export async function reloadAndVerify(endpoint,expected){
 const c=await connect(endpoint);
 try{
  const started=await c.evaluate("setTimeout(() => chrome.runtime.reload(), 150); true");
  if(started!==true)throw Error('Extension reload was not scheduled');
  await sleep(350);
  let last='Extension worker unavailable';
  const deadline=Date.now()+25000;
  while(Date.now()<deadline){
   try{
    const found=await c.evaluate('chrome.runtime.getManifest().version');
    if(found===expected)return {version:found,reloaded:true};
    last='Worker still reports '+found;
   }catch(error){last=error.message}
   await sleep(180);
  }
  throw Error('Reload did not produce Extension '+expected+': '+last);
 }finally{c.close()}
}
