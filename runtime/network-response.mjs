// One-shot, owned-target JSON response observer. No headers, credentials,
// raw CDP handles, or persistent response capture leave the Runtime.
const MAX_BYTES=8*1024*1024;
function webUrl(value){
  const u=new URL(value);
  if(u.username||u.password||u.hash||!(u.protocol==='https:'||
    u.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname)))
    throw Error('wait_for_response requires HTTPS or loopback HTTP URLs');
  return u;
}
export function responseOptions(options={}){
  const {url,navigate,timeout_ms=15000,max_bytes=MAX_BYTES}=options;
  const expected=webUrl(url),page=webUrl(navigate);
  if(expected.origin!==page.origin)throw Error('response and navigation must share an origin');
  if(!Number.isInteger(timeout_ms)||timeout_ms<1||timeout_ms>30000||
     !Number.isInteger(max_bytes)||max_bytes<1||max_bytes>MAX_BYTES)
    throw Error('invalid response timeout or size limit');
  return {expected,page,timeout_ms,max_bytes};
}
export async function observeJsonResponse(browser,sessionId,options,isOwned){
  const {expected,page,timeout_ms,max_bytes}=responseOptions(options);
  const matches=value=>{
    try{const u=new URL(value);return u.origin===expected.origin&&
      u.pathname===expected.pathname&&(!expected.search||u.search===expected.search);}
    catch{return false;}
  };
  const active=()=>isOwned()&&!browser.closed;
  let settle,timer,done=false,reading=false;
  const requests=new Map(),responses=new Map(),off=[];
  let navigation=null;
  const answer=new Promise(resolve=>{settle=resolve;});
  const finish=result=>{
    if(done)return;
    done=true;clearTimeout(timer);
    for(const unsubscribe of off)unsubscribe();
    settle(result);
  };
  function on(method,callback){
    off.push(browser.on(method,(p,owner)=>{
      if(done||owner!==sessionId)return;
      if(!active()){finish(null);return;}
      callback(p);
    }));
  }
  // Only requests started after arming the observer qualify. Redirects
  // replace the prior request identity, so a nonmatching redirect is ignored.
  on('Network.requestWillBeSent',p=>{
    requests.delete(p.requestId);responses.delete(p.requestId);
    if(p.request?.method==='GET'&&matches(p.request.url)&&requests.size+responses.size<32)
      requests.set(p.requestId,{loaderId:p.loaderId,frameId:p.frameId});
  });
  on('Network.responseReceived',p=>{
    if(!requests.has(p.requestId)||!matches(p.response?.url))return;
    if(p.response.status!==200||!/^application\/(?:[\w.+-]*\+)?json(?:\s*;|$)/i.test(p.response.mimeType||'')){
      requests.delete(p.requestId);return;
    }
    responses.set(p.requestId,{status:p.response.status,url:p.response.url,...requests.get(p.requestId)});
  });
  on('Network.loadingFailed',p=>{requests.delete(p.requestId);responses.delete(p.requestId);});
  function consume(requestId,response){
    if(done||reading||!navigation||!response.finished)return;
    if(response.loaderId!==navigation.loaderId||response.frameId!==navigation.frameId)return;
    if(response.encodedDataLength>max_bytes){finish(null);return;}
    reading=true;
    void (async()=>{
      try{
        const result=await browser.send('Network.getResponseBody',{requestId},sessionId);
        if(done||!active()){finish(null);return;}
        const bytes=Buffer.from(result.body||'',result.base64Encoded?'base64':'utf8');
        if(bytes.length>max_bytes){finish(null);return;}
        const json=JSON.parse(bytes.toString('utf8'));
        finish({status:response.status,url:response.url,json});
      }catch{finish(null);}
    })();
  }
  on('Network.loadingFinished',p=>{
    const response=responses.get(p.requestId);
    requests.delete(p.requestId);
    if(!response)return;
    Object.assign(response,{finished:true,encodedDataLength:p.encodedDataLength});
    if(navigation){
      consume(p.requestId,response);
      responses.delete(p.requestId);
    }
  });
  timer=setTimeout(()=>finish(null),timeout_ms);
  // Register all listeners before triggering navigation.
  try{
    if(!active())finish(null);
    else {
      // Hold the navigation effect until CDP acknowledges it; do not release
      // a lease while a previously issued browser operation remains pending.
      const nav=browser.send('Page.navigate',{url:page.href},sessionId).then(result=>{
        if(done)return;
        if(result.errorText||!result.loaderId||!result.frameId){finish(null);return;}
        navigation=result;
        for(const [id,response] of responses){
          consume(id,response);
          if(response.finished)responses.delete(id);
        }
      },()=>finish(null));
      const result=await answer;
      await nav;
      return active()?result:null;
    }
    return await answer;
  }finally{finish(null);}
}
