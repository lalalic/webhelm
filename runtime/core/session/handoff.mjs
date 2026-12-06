import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {readIdlePort,idleOrigin,LEGACY_IDLE_PORT} from '../../idle-config.mjs';

export function restartPlan(sessions,workspaces,designIds=[]){
  if(!Array.isArray(workspaces)||!Array.isArray(designIds))throw Error('Unknown Workspace or Design ownership');
  const records=[],exempt=new Set();
  for(const s of sessions.values()){
    const w=workspaces.find(w=>w.name===s.workspace);
    const tab=s.leasedTabs.get(s.targetId);
    if(w?.initialized!==true||w.blockRuntimeRestart!==false||!Number.isInteger(tab)||tab<=0||
      !w.leasedTabIds?.includes(tab)||!w.tabs?.some(t=>t.tabId===tab&&t.groupId===w.groupId)||s.targets.size!==1||s.leasedTabs.size!==1||s.targetId!==s.rootTargetId||
      s.inFlight||s.pendingEffects||s.closing||s.poisoned||s.healing||s.userAction||s.localFileServer||
      s.demoCapture||s.demoEngine||s.initScripts.size||designIds.includes(s.session_id)||!s.idleUrls.get(s.targetId))continue;
    if(exempt.has(tab))throw Error('Duplicate resident Tab ownership');
    exempt.add(tab);
    records.push({session_id:s.session_id,workspace:s.workspace,tab_id:tab,target_id:s.targetId,idle_url:s.idleUrls.get(s.targetId)});
  }
  let blocking_lease_count=0;
  for(const w of workspaces){
    if(w.initialized&&(!Array.isArray(w.leasedTabIds)||!Array.isArray(w.tabs)))throw Error('Unknown Workspace leases');
    if(!w.initialized&&w.leasedTabIds?.length)throw Error('Uninitialized Workspace has leases');
    for(const id of w.leasedTabIds||[])if(!exempt.has(id))blocking_lease_count++;
  }
  const blocking_session_count=sessions.size-records.length;
  return {session_count:sessions.size,blocking_session_count,blocking_lease_count,
    restart_allowed:!blocking_session_count&&!blocking_lease_count&&records.length<=24,records};
}
// Force may discard ordinary Sessions, never a restart-tolerant workspace's
// owned tab. If its Session cannot be handed off safely, defer rather than
// navigating the resident page or claiming it was preserved.
export function forcedRestartPlan(sessions,workspaces,designIds=[]){
 const plan=restartPlan(sessions,workspaces,designIds);
 const protectedNames=new Set(workspaces.filter(w=>w.blockRuntimeRestart===false).map(w=>w.name));
 const residentIds=new Set(plan.records.map(r=>r.session_id));
 const unsafe=[...sessions.values()].filter(s=>protectedNames.has(s.workspace)&&!residentIds.has(s.session_id));
 if(unsafe.length||plan.records.length>24)throw Error('Restart-tolerant Session cannot be safely handed off');
 return {...plan,restart_allowed:true};
}
export function handoffPath(runtime){return path.join(runtime,'node-session-handoff.json');}
export function writeHandoff(runtime,records,chrome){
  if(!records.length)return;
  if(typeof chrome?.endpoint!=='string')throw Error('Unknown Chrome identity');
  const file=handoffPath(runtime);
  if(fs.existsSync(file))throw Error('Unresolved Node Session handoff');
  const temp=file+'.'+randomUUID()+'.tmp';
  try{
    fs.writeFileSync(temp,JSON.stringify({schema:1,chrome:{pid:chrome?.pid??null,endpoint:chrome?.endpoint},sessions:records}),{mode:0o600,flag:'wx'});
    fs.linkSync(temp,file);
  }finally{fs.rmSync(temp,{force:true});}
}
export function readHandoff(runtime,configRoot){
  const file=handoffPath(runtime);
  if(!fs.existsSync(file))return null;
  const st=fs.lstatSync(file);
  if(!st.isFile()||st.size>65536||(process.platform!=='win32'&&((st.mode&0o077||st.uid!==process.getuid()))))throw Error('Invalid Node Session handoff receipt');
  const v=JSON.parse(fs.readFileSync(file,'utf8'));
  if(v.schema!==1||typeof v.chrome?.endpoint!=='string')throw Error('Invalid Node Session handoff');
  validateHandoffRecords(v.sessions,configRoot);
  return v;
}
export function validateHandoffRecords(records,configRoot){
  if(!Array.isArray(records)||records.length>24||!records.length)throw Error('Invalid Session handoff records');
  const ids=new Set(),tabs=new Set(),targets=new Set();
  for(const r of records){
    if(!/^[a-zA-Z0-9_-]+$/.test(r.session_id)||typeof r.workspace!=='string'||!r.workspace||
      typeof r.target_id!=='string'||!r.target_id||!Number.isInteger(r.tab_id)||r.tab_id<=0||
      typeof r.idle_url!=='string'||ids.has(r.session_id)||tabs.has(r.tab_id)||targets.has(r.target_id))throw Error('Invalid or repeated handoff ownership');
    const u=new URL(r.idle_url);
    if(u.origin!==idleOrigin(readIdlePort(configRoot)??LEGACY_IDLE_PORT)&&!(u.protocol==='chrome-extension:'&&u.host==='kkkpgmhpoeceojalkpfdidffdfnlgdog'))throw Error('Invalid handoff Idle origin');
    if(u.pathname!=='/helm.html'||u.searchParams.get('role')!=='idle'||u.searchParams.get('workspace')!==r.workspace)throw Error('Invalid handoff Idle identity');
    ids.add(r.session_id);tabs.add(r.tab_id);targets.add(r.target_id);
  }
  return records;
}
export async function restoreHandoff({receipt,sessions,browser,extensionCall,makeSession,attach,makeExtendedHelpers}){
  const {workspaces}=await extensionCall(null,'workspace.list');
  const checked=[];
  for(const r of receipt.sessions){
    const w=workspaces.find(w=>w.name===r.workspace&&w.initialized);
    const tab=w?.tabs?.find(t=>t.tabId===r.tab_id);
    const {targetInfo}=await browser.send('Target.getTargetInfo',{targetId:r.target_id});
    if(w?.blockRuntimeRestart!==false||!w.leasedTabIds?.includes(r.tab_id)||!tab||tab.groupId!==w.groupId||
      targetInfo?.targetId!==r.target_id||targetInfo.type!=='page'||tab.url!==targetInfo.url||
      w.tabs.filter(t=>t.url===tab.url).length!==1)
      throw Error('Handoff Tab or target identity changed: '+r.session_id);
    checked.push(r);
  }
  for(const r of checked){
    const s=makeSession(r);
    await attach(s,r.target_id,browser);
    s.sessionHelpers=await makeExtendedHelpers(s);
    sessions.set(r.session_id,s);
  }
  return checked.length;
}

export async function restoreStartupHandoff({receipt,sessions,connectBrowser,extensionCall,attach,makeExtendedHelpers,Mutex,visibleSessions,runtime}){
  const browser=await connectBrowser();
  await restoreHandoff({receipt,sessions,browser,extensionCall,attach,makeExtendedHelpers,makeSession:r=>({
    session_id:r.session_id,workspace:r.workspace,targetId:r.target_id,rootTargetId:r.target_id,workspaceSupported:true,
    targets:new Set(),attachments:new Map(),eventDisposers:new Map(),leasedTabs:new Map([[r.target_id,r.tab_id]]),
    idleUrls:new Map([[r.target_id,r.idle_url]]),initScripts:new Map(),mutex:new Mutex(),events:[],inFlight:0,pendingEffects:0,
    closing:false,poisoned:false,last_used_at:Date.now(),snapshotGeneration:0,snapshotTargetId:null,
  })});
  await extensionCall(null,'workspace.control.heartbeat',{sessions:visibleSessions(),queue:[]});
  fs.unlinkSync(handoffPath(runtime));
}
