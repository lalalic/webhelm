import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {SHARED_LOCAL_ROOT,CONFIG_ROOT,LOCAL_ROOT} from '../../config-paths.mjs';
import {vaultSecureFill,assertVaultUnlocked} from './vault-fill.mjs';
import {openVault} from '../../vault/vault-store.mjs';
import {secureFillFromFile} from './secure-fill.mjs';
import {appendOperationReceipt} from '../demo/operation-events.mjs';
import {prepareSecureInput} from './prepare-secure-input.mjs';
import {browserSnapshot} from './snapshot.mjs';
import {progressExpression,progressId} from './progress-overlay.mjs';
import {validateExtensionCommand,loadUserHelpers} from '../../user-helpers.mjs';
import {observeJsonResponse,responseOptions} from '../../network-response.mjs';
import {createWebMCPNamespace,listWebMCPTools,webmcpListOptions,readWebMCPTool,webmcpReadOptions} from '../../webmcp.mjs';
export function createBrowserHelpers({evaluate,cdp,connectBrowser,acquireIdentityLease,extensionCall,pendingLeaseTabIds,attach,sidFor,navigateIdle,targets,delay,leaseMutex,visibleSessions,getQueueRegistry}) {
function makeHelpers(s){
 const h={
  async js(expression,target_id){const target=target_id||s.targetId;await assertVaultUnlocked(s,cdp,target);return evaluate(s,expression,target)},
  async goto_url(url,{wait=true}={}){
    const nav=await cdp(s,'Page.navigate',{url});
    if(nav.errorText)throw Error('Navigation failed: '+nav.errorText);
    if(wait&&nav.loaderId){
      const deadline=Date.now()+15000;
      for(;;){
        const {frameTree}=await cdp(s,'Page.getFrameTree');
        if(frameTree?.frame?.loaderId===nav.loaderId)break;
        if(Date.now()>=deadline)throw Error('Navigation commit timed out');
        await delay(50);
      }
    }
    if(wait)await h.wait_for_load();
    return h.page_info();
  },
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
  async fill_input(selector,text){
    if(!await h.wait_for_element(selector))throw Error('element not found: '+selector);
    const first_ms=Date.now();
    const value=await evaluate(s,`(()=>{const e=document.querySelector(${JSON.stringify(selector)});const set=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value')?.set;if(set)set.call(e,${JSON.stringify(String(text))});else e.textContent=${JSON.stringify(String(text))};e.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:${JSON.stringify(String(text))}}));e.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
    if(value===true)appendOperationReceipt(s,{kind:'type',first_ms,last_ms:Date.now(),source:'dom_dispatch_ack',target_id:s.targetId});
    return value;
  },
  async click(selector){
    if(!await h.wait_for_element(selector))throw Error('element not found: '+selector);
    const first_ms=Date.now();
    const value=await evaluate(s,`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.click();return true})()`);
    if(value===true)appendOperationReceipt(s,{kind:'click',first_ms,last_ms:Date.now(),source:'dom_dispatch_ack',target_id:s.targetId});
    return value;
  },
  async native_click(selector){
    if(typeof selector!=='string'||selector.length<1||selector.length>512)
      throw Error('Native click requires an exact CSS selector');
    const tid=s.targetId;
    if(!tid||!s.targets.has(tid)||s.poisoned||s.closing)
      throw Error('Native click requires an owned active Session Tab');
    const position=await evaluate(s,`(()=>{
      if(document.visibilityState!=='visible')return null;
      const elements=[...document.querySelectorAll(${JSON.stringify(selector)})];
      if(elements.length!==1)return null;
      const e=elements[0],r=e.getBoundingClientRect(),style=getComputedStyle(e);
      if(e.matches(':disabled')||e.getAttribute('aria-disabled')==='true'
        ||e.closest('[inert],[aria-disabled="true"]')
        ||style.visibility!=='visible'||style.display==='none'||style.pointerEvents==='none'
        ||r.width<3||r.height<3||r.left<0||r.top<0||r.right>innerWidth||r.bottom>innerHeight)
        return null;
      const x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2);
      const hit=document.elementFromPoint(x,y);
      if(!hit||(hit!==e&&!e.contains(hit)))return null;
      return {x,y};
    })()`,tid);
    if(!position||!Number.isInteger(position.x)||!Number.isInteger(position.y))
      throw Error('Native click target ambiguous, hidden, disabled, or obstructed');
    if(s.targetId!==tid||!s.targets.has(tid))throw Error('Native click Session changed');
    const first_ms=Date.now();
    await cdp(s,'Input.dispatchMouseEvent',{type:'mouseMoved',x:position.x,y:position.y},tid);
    await cdp(s,'Input.dispatchMouseEvent',{
      type:'mousePressed',x:position.x,y:position.y,button:'left',clickCount:1,
    },tid);
    try {
      await cdp(s,'Input.dispatchMouseEvent',{
        type:'mouseReleased',x:position.x,y:position.y,button:'left',clickCount:1,
      },tid);
    } catch(error){
      // Best-effort recovery after a held mouse press; never press twice.
      await cdp(s,'Input.dispatchMouseEvent',{
        type:'mouseReleased',x:position.x,y:position.y,button:'left',clickCount:1,
      },tid).catch(()=>{});
      throw error;
    }
    appendOperationReceipt(s,{kind:'click',first_ms,last_ms:Date.now(),source:'cdp_dispatch_ack',target_id:tid});
    return {clicked:true};
  },
  async capture_screenshot(pathname){const b=await connectBrowser();if(s.poisoned || s.closing)throw Error('Session execution expired or closing');const data=await b.send('Page.captureScreenshot',{format:'png'},sidFor(s));if(s.poisoned || s.closing)throw Error('Session execution expired or closing');if(pathname)fs.writeFileSync(pathname,Buffer.from(data.data,'base64'));return data.data},
  async snapshot(interactive_only=false){return browserSnapshot(s,{evaluate,cdp},interactive_only)},
  async 'design_mode.enter'(){
    if(!s.workspaceSupported || !Number.isSafeInteger(s.leasedTabs.get(s.rootTargetId)))
      throw Error('Design Mode needs a verified managed leased Session Tab');
    // A newly acquired Session may not be in the last 3s daemon snapshot.
    await extensionCall(null,'workspace.control.heartbeat',{
      sessions:visibleSessions(),queue:(await getQueueRegistry()).list().items,
    });
    return extensionCall(s,'workspace.control.design.enter',{sessionId:s.session_id});
  },
  async 'design_mode.exit'(){
    return extensionCall(s,'workspace.control.design.exit',{sessionId:s.session_id});
  },
  async 'design_mode.status'(){
    return extensionCall(s,'workspace.control.design.status',{sessionId:s.session_id});
  },
  async workspace_status(){return extensionCall(s,'workspace.status',{name:s.workspace})},
  async workspace_capacity(){const r=await h.workspace_status();const idle=Array.isArray(r.idleTabIds)?r.idleTabIds.length:null,leased=Array.isArray(r.leasedTabIds)?r.leasedTabIds.length:null;return {name:r.name,poolSize:r.poolSize??null,maxCapacity:r.maxCapacity??r.poolSize??null,physicalTabs:r.physicalTabs??(idle!==null&&leased!==null?idle+leased:null),idle,leased,available:Number.isInteger(r.maxCapacity??r.poolSize)&&leased!==null?Math.max(0,(r.maxCapacity??r.poolSize)-leased):null}} ,
  async workspace_list(){return extensionCall(s,'workspace.list')},
  async show_progress(message){
    const id=progressId(s.session_id);
    s.progressTargets??=new Set();
    if(message===null){
      for(const target of s.progressTargets)
        if(s.targets.has(target))await evaluate(s,progressExpression(id,null),target).catch(()=>{});
      s.progressTargets.clear();return {displayed:false,cancelled:false};
    }
    const expression=progressExpression(id,message),target=s.targetId;
    s.progressTargets.add(target);
    return evaluate(s,expression,target);
  },
  async wait(seconds){return delay(seconds*1000)},
  async sleep(milliseconds){return delay(milliseconds)},
  async require_user_agree(selector){
    if(typeof selector!=='string'||!selector.trim())throw Error('Agreement checkbox selector required');
    const target=s.targetId;
    if(!s.targets.has(target))throw Error('Agreement requires an owned Session Tab');
    return evaluate(s,`(()=>{
      const matches=document.querySelectorAll(${JSON.stringify(selector)});
      if(matches.length!==1)throw Error('Agreement selector must match exactly one checkbox');
      const e=matches[0];
      if(!(e instanceof HTMLInputElement)||e.type!=='checkbox')
        throw Error('Agreement control must be a native checkbox');
      const box=e.getBoundingClientRect(),style=getComputedStyle(e);
      if(e.matches(':disabled')||e.closest('[inert],[aria-disabled="true"]')||
        box.width<=0||box.height<=0||style.visibility!=='visible'||style.display==='none'||Number(style.opacity)===0)
        throw Error('Agreement checkbox must be visible and enabled');
      if(e.checked){
        if(e.indeterminate)throw Error('Agreement checkbox has an ambiguous checked state');
        return {checked:true,clicked:false};
      }
      e.click();
      if(!e.isConnected||document.querySelectorAll(${JSON.stringify(selector)}).length!==1||
        document.querySelector(${JSON.stringify(selector)})!==e||!e.checked||e.indeterminate)
        throw Error('Agreement checkbox activation not confirmed');
      return {checked:true,clicked:true};
    })()`,target);
  },
  async prepare_secure_input(input){
    const target=s.targetId;
    return prepareSecureInput({
      target:input,
      owned:()=>!!target&&!s.poisoned&&!s.closing&&s.targetId===target&&s.targets.has(target),
      evaluate:expression=>evaluate(s,expression,target),
    });
  },
  // Names, sites and kinds of this Profile's Vault entries; never values.
  vault_entries(){return openVault({config:CONFIG_ROOT,local:LOCAL_ROOT}).list()},
  async secure_fill(securityInputFile){
    if(securityInputFile&&typeof securityInputFile==='object')
      return vaultSecureFill(s,{evaluate,cdp,layout:{config:CONFIG_ROOT,local:LOCAL_ROOT}},securityInputFile);
    const target=s.targetId;
    const current=async()=>evaluate(s,'location.href',target);
    const initial=await current();
    return secureFillFromFile({
      file:securityInputFile,localRoot:SHARED_LOCAL_ROOT,
      pageURL:initial,sessionId:s.session_id,
      getCurrentURL:async()=>{
        if(s.poisoned||s.closing||s.targetId!==target)throw Error('Security input Session expired');
        return current();
      },
      focus:async(selector,url)=>{
        if(s.targetId!==target)return false;
        return evaluate(s,`(()=>{
          if(location.href!==${JSON.stringify(url)})return false;
          const fields=[...document.querySelectorAll(${JSON.stringify(selector)})]
            .filter(e=>{const box=e.getBoundingClientRect();return box.width>0&&box.height>0});
          const f=fields[0];
          if(fields.length!==1||!(f instanceof HTMLInputElement)||f.value!==''||f.disabled||f.readOnly||
            !(f.type==='password'||(f.autocomplete||'').split(' ').includes('one-time-code')))return false;
          fields[0].setAttribute('data-webhelm-secure-input','');
          fields[0].focus();return document.activeElement===fields[0];
        })()`,target);
      },
      confirmFilled:async(url,selector)=>{
        if(s.targetId!==target)return false;
        return evaluate(s,`(()=>{
          if(location.href!==${JSON.stringify(url)})return false;
          const fields=[...document.querySelectorAll(${JSON.stringify(selector)})]
            .filter(e=>{const b=e.getBoundingClientRect();return b.width>0&&b.height>0});
          return fields.length===1&&fields[0].value.length>0;
        })()`,target);
      },
      insertText:async(secret)=>{
        if(s.targetId!==target)throw Error('Security input Session changed');
        s.demoOperationSuppressed=true;
        try { await cdp(s,'Input.insertText',{text:secret},target); }
        finally { s.demoOperationSuppressed=false; }
      },
    });
  },
  async type_text(text){
    const first_ms=Date.now(),value=await cdp(s,'Input.insertText',{text:String(text)});
    appendOperationReceipt(s,{kind:'type',first_ms,last_ms:Date.now(),source:'cdp_dispatch_ack',target_id:s.targetId});
    return value;
  },
  async press_key(key){
    const codes={Escape:27,ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,Enter:13,Tab:9,Backspace:8,Delete:46};
    if(!Object.hasOwn(codes,key))throw Error('unsupported key');
    const p={key,code:key,windowsVirtualKeyCode:codes[key]};
    const first_ms=Date.now();
    await cdp(s,'Input.dispatchKeyEvent',{...p,type:'keyDown'});
    await cdp(s,'Input.dispatchKeyEvent',{...p,type:'keyUp'});
    appendOperationReceipt(s,{kind:'key',first_ms,last_ms:Date.now(),source:'cdp_dispatch_ack',target_id:s.targetId});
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
    await assertVaultUnlocked(s,cdp,target);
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
  async set_focus_emulation(enabled){
    if(typeof enabled!=='boolean')throw Error('Focus emulation must be a boolean');
    const tid=s.targetId;
    if(!tid||!s.targets.has(tid))throw Error('Focus emulation needs an owned active Session Tab');
    // Chrome can block Gemini's Send handler when a leased tab is hidden.
    // Emulate page visibility on the CDP Session instead of activating the
    // window or stealing focus from the user. Action must reset in finally.
    await cdp(s,'Emulation.setFocusEmulationEnabled',{enabled},tid);
    const visible=await evaluate(s,'document.visibilityState === "visible"',tid);
    return {enabled,visible:visible===true};
  },
  events(){const e=s.events.filter(e=>e.target_id===s.targetId);s.events=s.events.filter(e=>e.target_id!==s.targetId);return e},
  async current_url(){return (await h.page_info()).url},
  async title(){return (await h.page_info()).title}
 };
 // Revoke even helper references retained by unresolved async VM scripts.
 // A rejected async VM execution does not cancel browser operations it
 // already started. Keep their tab ownership until those operations settle.
 const effectHelpers=new Set(['js','goto_url','wait_for_response','new_tab','close_tab','fill_input','native_click','press_key','add_init_script','list_frames','js_in_frame',
   'click','capture_screenshot','snapshot','type_text','upload_file','switch_tab','activate_tab','set_focus_emulation','secure_fill','prepare_secure_input','require_user_agree','show_progress',
   'design_mode.enter','design_mode.exit']);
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
  const custom=await loadUserHelpers(path.join(SHARED_LOCAL_ROOT,'helpers'),h,async(execute,args)=>{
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
        await assertVaultUnlocked(s,cdp,target);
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


return {makeExtendedHelpers,removeInitScripts};
}
