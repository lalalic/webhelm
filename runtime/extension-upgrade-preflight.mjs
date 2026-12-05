// Read-only Chrome tab inspection before stopping a managed Runtime.
// Never wakes an extension page, navigates a Tab or activates a window.
const PREFIX='chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/';
const timeout=ms=>AbortSignal.timeout(ms);
export function checkSilentUpgradeTabs(tabs,groups){
  if(!Array.isArray(tabs)||!Array.isArray(groups))throw Error('Chrome tab preflight failed');
  for(const tab of tabs){
    if(typeof tab?.pendingUrl==='string'&&tab.pendingUrl.startsWith(PREFIX))throw Error('WebHelm navigation is pending; silent upgrade deferred');
    if(typeof tab?.url!=='string'||!tab.url.startsWith(PREFIX))continue;
    const url=new URL(tab.url);
    const workspace=url.searchParams.get('workspace');
    const group=groups.find(g=>g.id===tab.groupId&&g.windowId===tab.windowId);
    if(tab.active||tab.pendingUrl||url.pathname!='/helm.html'||url.searchParams.get('role')!=='idle'
      ||!workspace||!group||group.title!==workspace)
      throw Error('WebHelm page is visible, loading or not an idle Tab; silent upgrade deferred');
  }
  return true;
}
export async function preflightSilentUpgrade(endpoint){
  const url=new URL(endpoint);
  if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!Number.isInteger(Number(url.port))||!url.port)
    throw Error('Silent upgrade requires local managed Chrome endpoint');
  const meta=await (await fetch(url.origin+'/json/version',{signal:timeout(1500)})).json();
  const target=new URL(meta.webSocketDebuggerUrl);
  if(target.protocol!=='ws:'||target.hostname!==url.hostname||target.port!==url.port)
    throw Error('Chrome WebSocket endpoint mismatch');
  const ws=new WebSocket(target.href);
  const pending=new Map();
  let seq=0;
  const call=(method,params={},sessionId)=>new Promise((resolve,reject)=>{
    const id=++seq;
    pending.set(id,{resolve,reject});
    ws.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));
  });
  const session=async()=>{
    await new Promise((resolve,reject)=>{
      ws.addEventListener('open',resolve,{once:true});
      ws.addEventListener('error',reject,{once:true});
    });
    const targets=(await call('Target.getTargets')).targetInfos;
    const worker=targets.find(t=>t.type==='service_worker'&&t.url?.startsWith(PREFIX));
    if(!worker)throw Error('WebHelm worker is asleep; silent upgrade deferred');
    const {sessionId}=await call('Target.attachToTarget',{targetId:worker.targetId,flatten:true});
    try{
      const expression="(async()=>({tabs:(await chrome.tabs.query({})).map(({id,groupId,windowId,url,active,pendingUrl})=>({id,groupId,windowId,url,active,pendingUrl})),groups:(await chrome.tabGroups.query({})).map(({id,title,windowId})=>({id,title,windowId}))}))()";
      const result=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},sessionId);
      if(result.exceptionDetails)throw Error('Extension tab preflight evaluation failed');
      return checkSilentUpgradeTabs(result.result?.value?.tabs,result.result?.value?.groups);
    }finally{
      await call('Target.detachFromTarget',{sessionId}).catch(()=>{});
    }
  };
  ws.addEventListener('message',event=>{
    let value;try{value=JSON.parse(event.data)}catch{return}
    if(!pending.has(value.id))return;
    const {resolve,reject}=pending.get(value.id);
    pending.delete(value.id);
    value.error?reject(Error(value.error.message)):resolve(value.result);
  });
  try{
    return await Promise.race([
      session(),
      new Promise((_,reject)=>{
        const id=setTimeout(()=>reject(Error('Chrome tab preflight timed out')),4500);
        id.unref?.();
        ws.addEventListener('close',()=>clearTimeout(id),{once:true});
      }),
    ]);
  }finally{
    ws.close();
  }
}
