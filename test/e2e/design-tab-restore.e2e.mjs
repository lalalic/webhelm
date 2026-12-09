import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
const root=fs.mkdtempSync(path.join(process.env.WEBHELM_TEST_TMP||'/tmp','webhelm-design-'));
const ext=path.join(root,'extension'), profile=path.join(root,'profile');
fs.mkdirSync(ext);
fs.copyFileSync(fileURLToPath(new URL('../../runtime/extension/design-mode.mjs',import.meta.url)),path.join(ext,'design-mode.mjs'));
fs.writeFileSync(path.join(ext,'manifest.json'),JSON.stringify({manifest_version:3,name:'Design Mode Test',version:'1.0',permissions:['tabs','tabGroups','storage'],background:{service_worker:'worker.mjs',type:'module'}}));
fs.writeFileSync(path.join(ext,'worker.mjs'),`import {DesignMode} from './design-mode.mjs';
globalThis.run=async()=>{
 const agent=(await chrome.tabs.query({}))[0];
 const group=await chrome.tabs.group({tabIds:[agent.id]});
 await chrome.tabGroups.update(group,{title:'WebHelm',collapsed:true});
 const peer=await chrome.tabs.create({windowId:agent.windowId,url:'about:blank',active:true});
 const right=await chrome.tabs.create({windowId:agent.windowId,url:'about:blank',active:false});
 const mode=new DesignMode(chrome,{designCompanionTabIds:new Set(),designActiveGroupIds:new Set(),configuredWorkspace:async()=>({entry:{}}),isOwnedTab:()=>false},{status:async()=>({connected:true,sessions:[{session_id:'s',tabId:agent.id,workspace:'WebHelm'}]})});
 const original=await chrome.tabs.query({windowId:agent.windowId});
 await mode.bindSession('s',peer.id);
 const extra=await chrome.tabs.create({windowId:agent.windowId,url:'about:blank',active:false});
 await chrome.tabs.group({groupId:group,tabIds:[extra.id]});
 const during=await chrome.tabs.query({windowId:agent.windowId});
 await mode.exit('s');
 const after=await chrome.tabs.query({windowId:agent.windowId});
 const pick=tabs=>tabs.map(({id,index,groupId,splitViewId})=>({id,index,groupId,splitViewId}));
 return {original:pick(original),during:pick(during),after:pick(after),agent:agent.id,peer:peer.id,right:right.id,extra:extra.id,group};
};`);
const chrome=spawn(process.env.WEBHELM_TEST_CHROME||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',['--headless=new','--no-first-run','--no-default-browser-check','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});
try {
 let port,worker,browser;
 for(let i=0;i<100;i++){
  try{
   port=fs.readFileSync(path.join(profile,'DevToolsActivePort'),'utf8').split('\n')[0];
   browser=await (await fetch('http://127.0.0.1:'+port+'/json/version')).json();
   if(browser.webSocketDebuggerUrl)break;
  }catch{}
  await sleep(150);
 }
 assert.ok(browser?.webSocketDebuggerUrl,'isolated Chrome started');
 const browserWs=new WebSocket(browser.webSocketDebuggerUrl);
 await new Promise((resolve,reject)=>{browserWs.onopen=resolve;browserWs.onerror=reject});
 const load=await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('Extension load timed out')),10000);
  browserWs.onmessage=e=>{const r=JSON.parse(e.data);if(r.id===1){clearTimeout(timer);resolve(r)}};
  browserWs.send(JSON.stringify({id:1,method:'Extensions.loadUnpacked',params:{path:ext}}));
 });
 browserWs.close();
 assert.ok(load.result?.id,JSON.stringify(load));
 for(let i=0;i<100;i++){
  try{
   port=fs.readFileSync(path.join(profile,'DevToolsActivePort'),'utf8').split('\n')[0];
   worker=(await (await fetch('http://127.0.0.1:'+port+'/json/list')).json()).find(t=>t.type==='service_worker'&&t.url.endsWith('/worker.mjs'));
   if(worker)break;
  }catch{}
  await sleep(150);
 }
 assert.ok(worker,'extension service worker discovered');
 await sleep(1000);
 const ws=new WebSocket(worker.webSocketDebuggerUrl);
 await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject});
 const result=await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('Chrome evaluation timed out')),15000);
  ws.onmessage=e=>{const r=JSON.parse(e.data);if(r.id===1){clearTimeout(timer);resolve(r)}};
  ws.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression:'globalThis.run()',returnByValue:true,awaitPromise:true}}));
 });
 ws.close();
 assert.ok(!result.result?.exceptionDetails,JSON.stringify(result.result?.exceptionDetails));
 const data=result.result.result.value;
 console.log(JSON.stringify(data));
 assert.equal(data.after.find(t=>t.id===data.peer).groupId,-1);
 assert.deepEqual(data.after.map(t=>t.id),[data.agent,data.extra,data.peer,data.right]);
 console.log('REAL CHROME DESIGN TAB RESTORE PASS');
}finally{
 chrome.kill('SIGTERM');
 await Promise.race([new Promise(resolve=>chrome.once('exit',resolve)),sleep(3000)]);
 fs.rmSync(root,{recursive:true,force:true});
}
