// One-time, background-only migration of Extension-owned Idle Tabs to the
// stable Runtime HTTP origin. Never switches active tabs or group membership.
import {connect} from "./extension-direct-update.mjs";
import {readIdlePort,idleOrigin,LEGACY_IDLE_PORT} from './idle-config.mjs';
import {PERSISTENT_IDLE_KEY} from "./extension/workspace-state.mjs";

export async function migrateIdleTabs(endpoint,configuredOrigin=idleOrigin(readIdlePort()??LEGACY_IDLE_PORT)){
 const health=await fetch(configuredOrigin+"/health",{signal:AbortSignal.timeout(3000)});
 if(!health.ok||(await health.text())!=="webhelm-idle-v1")throw Error("Runtime Idle host not ready");
 const c=await connect(endpoint);
 try{
  const origin=JSON.stringify(configuredOrigin),key=JSON.stringify(PERSISTENT_IDLE_KEY);
  const expr=`(async()=>{
   const origin=${origin},key=${key};
   const tabs=await chrome.tabs.query({});
   const groups=await chrome.tabGroups.query({});
   const config=(await chrome.storage.local.get("browserWorkspaceManager.v1"))["browserWorkspaceManager.v1"]||{};
   const saved=(await chrome.storage.local.get(key))[key];
   if(saved!==undefined&&saved!==origin)throw Error("Configured Idle origin differs from saved Profile origin");
   const legacyOrigin=new URL(chrome.runtime.getURL("helm.html")).origin;
   const owned=tabs.filter(tab=>{
    try{
     const url=new URL(tab.url||"");
     return url.origin===legacyOrigin&&url.pathname==="/helm.html"&&
       url.searchParams.get("role")==="idle";
    }catch{return false}
   });
   if(owned.length>64)throw Error("Too many legacy Idle Tabs");
   for(const tab of owned){
    const url=new URL(tab.url),workspace=url.searchParams.get("workspace");
    const group=groups.find(group=>group.id===tab.groupId);
    if(!workspace||!config.workspaces?.[workspace]||group?.title!==workspace||
      tab.active||tab.pendingUrl||tab.status==="loading")
      throw Error("Legacy Idle Tab is active, loading, or has uncertain ownership");
   }
   const moved=[];
   try{
    await chrome.storage.local.set({[key]:origin});
    for(const tab of owned){
     const u=new URL(tab.url);
     const destination=origin+"/helm.html"+u.search;
     await chrome.tabs.update(tab.id,{url:destination,active:false});
     let observed=null;
     for(let n=0;n<40;n++){
      observed=await chrome.tabs.get(tab.id);
      if(observed.url===destination)break;
      await new Promise(resolve=>setTimeout(resolve,50));
     }
     if(observed.url!==destination||observed.groupId!==tab.groupId||observed.active)
      throw Error("Idle migration modified Tab or Group identity");
     moved.push({tabId:tab.id,oldUrl:tab.url,newUrl:destination,groupId:tab.groupId});
    }
    return {moved,saved};
   }catch(error){
    for(const tab of moved.reverse())
     await chrome.tabs.update(tab.tabId,{url:tab.oldUrl,active:false}).catch(()=>{});
    if(saved===undefined)await chrome.storage.local.remove(key);
    else await chrome.storage.local.set({[key]:saved});
    throw error;
   }
  })()`;
  const result=await c.evaluate(expr);
  if(!result||!Array.isArray(result.moved))throw Error("Invalid Idle migration receipt");
  return result;
 }finally{c.close()}
}
export async function restoreIdleTabs(endpoint,receipt){
 const c=await connect(endpoint);
 try{
  const expr=`(async()=>{
   const receipt=${JSON.stringify(receipt)},key=${JSON.stringify(PERSISTENT_IDLE_KEY)};
   for(const item of receipt.moved){
    const tab=await chrome.tabs.get(item.tabId);
    if(tab.groupId!==item.groupId||tab.url!==item.newUrl||tab.active)
     throw Error("Cannot roll back modified Idle Tab");
    await chrome.tabs.update(item.tabId,{url:item.oldUrl,active:false});
   }
   if(receipt.saved===undefined)await chrome.storage.local.remove(key);
   else await chrome.storage.local.set({[key]:receipt.saved});
   return true;
  })()`;
  if(await c.evaluate(expr)!==true)throw Error("Idle migration rollback failed");
 }finally{c.close()}
}
