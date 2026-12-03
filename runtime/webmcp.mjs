// One-shot WebMCP discovery and read on the owned main frame. Keep CDP private to Runtime.
// Tool output is untrusted data; consumers must validate their own schemas.
const locks = new WeakMap();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const MAX_OUTPUT = 1024 * 1024;

// Reserve the control namespace and JS protocol names. No site can
// override discovery or turn the namespace into a thenable.
const reservedNames=new Set(['tools','then','constructor','prototype','toString','toJSON','valueOf','inspect','hasOwnProperty','isPrototypeOf','propertyIsEnumerable','toLocaleString']);
const isCallableToolName=name=>typeof name==='string'&&name.length>0&&name.length<=200&&
  !name.startsWith('__')&&!reservedNames.has(name);

export function createWebMCPNamespace({list,read}){
  const controls=Object.create(null);
  Object.defineProperty(controls,'tools',{value:(options={})=>list(options),enumerable:true});
  Object.freeze(controls);
  return new Proxy(controls,{
    get(target,name,receiver){
      if(Reflect.has(target,name))return Reflect.get(target,name,receiver);
      if(!isCallableToolName(name))return undefined;
      return (input={},options={})=>read(name,input,options);
    }
  });
}

export function webmcpReadOptions(name, input = {}, options = {}) {
  const { discovery_ms = 500, timeout_ms = 3000 } = options;
  if (typeof name !== 'string' || !name.trim() || name.length > 200 ||
      !input || typeof input !== 'object' || Array.isArray(input) ||
      !Number.isInteger(discovery_ms) || discovery_ms < 0 || discovery_ms > 5000 ||
      !Number.isInteger(timeout_ms) || timeout_ms < 1 || timeout_ms > 30000)
    throw Error('invalid WebMCP read options');
  return { name, input, discovery_ms, timeout_ms };
}

export function webmcpListOptions(options = {}) {
  const { discovery_ms = 500 } = options;
  if (!Number.isInteger(discovery_ms) || discovery_ms < 0 || discovery_ms > 5000)
    throw Error('invalid WebMCP discovery options');
  return { discovery_ms };
}

export function listWebMCPTools(browser, sessionId, options, isOwned) {
  return withWebMCP(browser, sessionId, webmcpListOptions(options), isOwned);
}

export function readWebMCPTool(browser, sessionId, options, isOwned) {
  return withWebMCP(browser, sessionId,
    webmcpReadOptions(options.name,options.input,options), isOwned);
}

async function withWebMCP(browser, sessionId, {name,input,discovery_ms,timeout_ms}, isOwned) {
  // WebMCP.enable/disable is scoped to an attachment. Serialize operations
  // on that attachment, never unrelated tabs or Sessions.
  let bySession=locks.get(browser);
  if(!bySession){bySession=new Map();locks.set(browser,bySession);}
  const previous=bySession.get(sessionId)||Promise.resolve();
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const tail=previous.then(()=>gate);
  bySession.set(sessionId,tail);
  await previous;
  try{return await read();}
  finally{release();if(bySession.get(sessionId)===tail)bySession.delete(sessionId);}

  async function read(){
    const active=()=>isOwned()&&!browser.closed;
    if(!active())return null;
    const off=[],tools=new Map(),responses=new Map();
    let enabled=false, invalidated=false, invocationId, settled=false, notify=()=>{};
    const on=(method,fn)=>off.push(browser.on(method,(p,owner)=>{
      if(owner===sessionId&&active()&&!invalidated)fn(p);
    }));
    try{
      const {frameTree}=await browser.send('Page.getFrameTree',{},sessionId);
      const frameId=frameTree?.frame?.id;
      if(!frameId||!active())return null;
      on('Page.frameNavigated',p=>{if(p.frame?.id===frameId){invalidated=true;notify();}});
      on('Page.navigatedWithinDocument',p=>{if(p.frameId===frameId){invalidated=true;notify();}});
      on('WebMCP.toolsAdded',p=>{
        for(const t of p.tools||[])if(t.frameId===frameId)tools.set(t.name,t);
        notify();
      });
      on('WebMCP.toolsRemoved',p=>{
        for(const t of p.tools||[])if(t.frameId===frameId)tools.delete(t.name);
        notify();
      });
      on('WebMCP.toolResponded',p=>{
        if(typeof p.invocationId==='string'&&responses.size<64)responses.set(p.invocationId,p);
        notify();
      });
      // Subscribe before enabling: Chrome sends existing registrations as events.
      enabled=true;
      try {
        await browser.send('WebMCP.enable',{},sessionId);
      } catch(error) {
        // Older Chrome reports an absent CDP domain as method not found.
        // Do not disguise transport failures or revoked ownership as no tools.
        const unsupported=/unknown (?:domain|method|command)|(?:method|command).*not found|(?:WebMCP\.enable).*wasn't found|not supported/i.test(error?.message||'');
        if(unsupported){
          enabled=false;
          return name===undefined&&active()&&!invalidated?[]:null;
        }
        throw error;
      }
      async function waitUntil(condition,ms){
        const end=Date.now()+ms;
        while(active()&&!invalidated&&!condition()&&Date.now()<end){
          await Promise.race([new Promise(resolve=>{notify=resolve;}),sleep(Math.min(50,Math.max(0,end-Date.now())))]);
          notify=()=>{};
        }
      }
      // Listing collects registrations throughout the discovery window.
      // Reading can stop early when its exact tool is registered.
      await waitUntil(()=>name!==undefined&&tools.has(name),discovery_ms);
      if(!active()||invalidated)return null;
      if(name===undefined){
        const definitions=[...tools.values()].map(({name,description,inputSchema,annotations})=>({
          name,description,inputSchema,annotations
        }));
        const serialized=JSON.stringify(definitions);
        if(Buffer.byteLength(serialized)>MAX_OUTPUT)return null;
        return JSON.parse(serialized);
      }
      // A readOnly annotation is a provider hint, not a security guarantee.
      // Only a specifically requested, registered read tool may be invoked.
      if(!active()||invalidated||tools.get(name)?.annotations?.readOnly!==true)return null;
      ({invocationId}=await browser.send('WebMCP.invokeTool',{frameId,toolName:name,input},sessionId));
      if(typeof invocationId!=='string')return null;
      await waitUntil(()=>responses.has(invocationId),timeout_ms);
      const response=responses.get(invocationId);
      settled=!!response;
      if(!active()||invalidated||response?.status!=='Completed'||!Object.hasOwn(response,'output'))return null;
      const serialized=JSON.stringify(response.output);
      if(serialized===undefined||Buffer.byteLength(serialized)>MAX_OUTPUT)return null;
      return JSON.parse(serialized);
    }catch{return null;}
    finally{
      for(const dispose of off)dispose();
      // Retain the lease until cancellation/disable have settled.
      if(invocationId&&!settled&&!browser.closed)
        await browser.send('WebMCP.cancelInvocation',{invocationId},sessionId).catch(()=>{});
      if(enabled&&!browser.closed)await browser.send('WebMCP.disable',{},sessionId).catch(()=>{});
    }
  }
}
