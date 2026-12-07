import {isCliWorkspaceName} from './workspace-names.mjs';
import {t, localizePage, localizeError} from "./i18n.mjs";
import {readKeptSites, keptSitesWithTitles, keepAliveAddCandidate, setStoredSite, readMenuWorkspaces, formatQueueElapsed} from './popup-data.mjs';
import {siteIsOffline} from './site-registry.mjs';
localizePage();
const el = id => document.getElementById(id);
el('extension-version').textContent = `v${chrome.runtime.getManifest().version}`;
let confirming = false;
let selectedProfile='default';
let chosen = null;
let lastSignature = '';
let lastQueueSignature = '';
let lastSiteSignature = '';
let currentSites = [];
let refreshRunning = false;
let canControlSites = false;
let addCandidate = null;
let addingSite = false;
let canEnableDesign = false;
let currentQueue = [];
let queueBusy = false;
let queueConnected = false;
const queueRows = new Map();
const queueGroups = new Map();
const queueThreadGroups = new Map();
const queueOpenedAtSeconds=Math.floor(Date.now()/1000);

async function rpc(method, args = {}) {
  const response = await chrome.runtime.sendMessage({method, args});
  if (!response?.ok) throw new Error(response?.error?.message || t("request_failed","WebHelm request failed"));
  return response.result;
}

function showConfirmation(action, params = {}) {
  chosen = {action, ...params};
  confirming = true;
  el('confirmation').hidden = false;
  el('confirm').textContent=t('confirm_stop','Confirm stop');
  if(action==='profile-delete'){
    el('confirm-text').textContent=t('delete_profile_confirm','Permanently delete Profile "$1"? Chrome will close and its tabs, logins and local settings will be removed.',params.profile);
    el('confirm').textContent=t('delete_profile','Delete Profile');
  } else if (action === 'stop-workspace') {
    el('confirm-text').textContent = t("stop_workspace","Stop all sessions in \"$1\"? Other workspaces are unaffected.",params.workspace);
  } else if (action === 'stop') {
    el('confirm-text').textContent = t("stop_session_confirm","Stop session $1…? Active work may be interrupted.",params.sessionId.slice(0,12));
  } else {
    throw new Error(t("unsupported_stop","Unsupported stop action"));
  }
}

function actionButton(label, disabled, onClick, className = '') {
  const button = document.createElement('button');
  button.textContent = label;
  if (className) button.className = className;
  button.disabled = disabled;
  button.addEventListener('click', onClick);
  return button;
}

function iconButton(kind, disabled, onClick, title, active = false) {
  const activeClass = active ? (kind === 'keepalive' ? ' site-enabled' : ' design-active') : '';
  const button = actionButton('', disabled, onClick, 'icon-button' + activeClass);
  button.title=title;
  button.setAttribute('aria-label',title);
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('width','16');
  svg.setAttribute('height','16');
  svg.setAttribute('fill','none');
  svg.setAttribute('stroke','currentColor');
  svg.setAttribute('stroke-width','1.8');
  svg.setAttribute('stroke-linecap','round');
  svg.setAttribute('stroke-linejoin','round');
  svg.setAttribute('aria-hidden','true');
  const paths=kind==='split'
    ? ['M12 3v18','M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z']
    : kind==='resume'
      ? ['M8 5l12 7-12 7z']
    : kind==='keepalive'
      ? ['M22 12h-4l-3 9L9 3l-3 9H2']
      : kind==="clear"
        ? ["M3 6h18","M8 6V4h8v2","M6 6l1 14h10l1-14","M10 10v6","M14 10v6"]
        : ['M6 6h12v12H6z','M9 9l6 6','M15 9l-6 6'];
  for(const d of paths){
    const path=document.createElementNS('http://www.w3.org/2000/svg','path');
    path.setAttribute('d',d);
    svg.append(path);
  }
  button.append(svg);
  return button;
}

function originForTab(url) {
  try { const site=new URL(url); return site.protocol === 'https:' ? site.origin : null; }
  catch { return null; }
}

function siteLabel(url) {
  const page = new URL(url);
  return page.hostname + (page.pathname === '/' ? '' : page.pathname);
}

function renderAddCandidate(candidate) {
  addCandidate = candidate;
  const add = el('keepalive-add');
  add.hidden = !candidate;
  add.disabled = addingSite;
}

el('keepalive-add').addEventListener('click',async()=>{
  if (!addCandidate || addingSite) return;
  addingSite = true;
  el('keepalive-add').disabled = true;
  try {
    const {id:tabId,origin,url} = addCandidate;
    await rpc('workspace.control.site.addActive',{tabId,origin,url});
    renderAddCandidate(null);
    lastSiteSignature=''; lastSignature='';
  } catch(error) { el('message').textContent=localizeError(error.message); }
  finally { addingSite=false; el('keepalive-add').disabled=false; refresh(); }
});

function renderKeptSites(sites, busy, connected) {
  const signature = JSON.stringify(sites) + `:${busy}:${connected}`;
  if (signature === lastSiteSignature) return;
  lastSiteSignature = signature;
  const target = el('keepalive-list');
  target.replaceChildren();
  if (!sites.length) {
    target.textContent=t("empty_sites","Add an active HTTPS tab or enable Keep Alive from a WebHelm Session.");
    return;
  }
  const labels={alive:t("logged_in","Logged in"),failed:t("heartbeat_failed","Heartbeat failed"),login_required:t("login_required","Login required"),unknown:t("login_unknown","Login not confirmed"),
    error:t("heartbeat_failed","Heartbeat failed"),release_error:t("release_failed","Tab release failed"),unsupported:t("no_heartbeat","No heartbeat action"),pending:t("checking_login","Checking login")};
  for (const site of sites) {
    const row=document.createElement('div'); row.className='keepalive-row';
    const loggedIn=site.status==='alive';
    const statusText=(labels[site.status] || labels.pending)+(site.paused?t("paused_suffix"," · Paused"):'')+(site.reason&&site.reason!==site.status?' · '+(labels[site.reason]||site.reason):'');
    const status=document.createElement('span'); status.className='keepalive-status';
    status.dataset.status=loggedIn?'alive':siteIsOffline(site)?'offline':'inactive';
    status.title=statusText;
    status.setAttribute('aria-hidden','true');
    const label=site.title || siteLabel(site.url);
    const name=actionButton(label,false,async()=>{
      try {
        if (canControlSites) await rpc('workspace.control.site.open',{siteId:site.id});
        else await chrome.tabs.create({url:site.url,active:true});
      } catch(error){el('message').textContent=localizeError(error.message);}
    },`tab-title keepalive-name ${loggedIn?'is-logged-in':''}`);
    name.title=t("site_tooltip","$1 · $2 · $3 · Click to open site",label,siteLabel(site.url),statusText);
    name.setAttribute('aria-label',t("site_open_label","$1: $2. Open site",label,statusText));
    const remove=actionButton('×',false,async()=>{
      try {
        if (canControlSites) await rpc('workspace.control.site.remove',{siteId:site.id});
        else await setStoredSite(chrome,site.url,false);
        lastSiteSignature='';lastSignature='';refresh();
      } catch(error){el('message').textContent=localizeError(error.message);}
    },'keepalive-remove');
    remove.title=t("remove_site","Remove $1 from Keep Alive",siteLabel(site.url));
    remove.setAttribute('aria-label',remove.title);
    row.append(status,name);
    if (site.paused) {
      const resume=actionButton('↻',!connected,async()=>{
        try {await rpc('workspace.control.site.resume',{siteId:site.id});lastSiteSignature='';refresh();}
        catch(error){el('message').textContent=localizeError(error.message);}
      },'keepalive-remove');
      resume.title=resume.getAttribute('aria-label') || t("resume_heartbeat","Resume heartbeat after signing in");
      resume.setAttribute('aria-label',resume.title);
      row.append(resume);
    }
    row.append(remove);
    target.append(row);
  }
}

function renderWorkspaces(workspaces, busy, connected) {
  const signature = JSON.stringify(workspaces.map(w => [
    w.name,w.initialized,w.available,w.poolSize,w.idleTabs,w.leasedTabs,w.sessions.map(s => [s.session_id,s.tab_title,s.tabId,s.tab_url,s.designActive,s.user_action]),
  ])) + ':' + JSON.stringify(currentSites.map(site=>[site.id,site.status])) + ':' + canControlSites + ':' + canEnableDesign + ':' + busy + ':' + connected;
  if (signature === lastSignature) return;
  lastSignature = signature;
  const target = el('workspace-list');
  target.replaceChildren();
  if (!workspaces.length) {
    target.textContent = t("no_workspaces","No configured workspaces");
    return;
  }
  for (const workspace of workspaces) {
    const row = document.createElement('section');
    row.className = 'workspace-row';
    const header = document.createElement('div');
    header.className = 'workspace-title';
    const heading = document.createElement('strong');
    heading.textContent = workspace.name;
    header.append(heading);
    if (workspace.showInMenu !== false) header.append(iconButton("clear", busy || !connected || !workspace.sessions.length,
      () => showConfirmation("stop-workspace", {workspace:workspace.name}), t("clear_sessions","Clear sessions")));
    const info = document.createElement('div');
    info.className = 'workspace-details';
    const count = workspace.sessions.length;
    const sessions = count === 1 ? t("one_session","$1 session",count) : t("many_sessions","$1 sessions",count);
    info.textContent = workspace.initialized
      ? t("workspace_stats","$1/$2 available · $3 idle · $4",workspace.available,workspace.poolSize,workspace.idleTabs,sessions)
      : t("workspace_unavailable","Unavailable · $1",sessions);
    row.append(header);
    if (workspace.showInMenu !== false) row.append(info);
    for (const session of workspace.sessions) {
      const sessionRow = document.createElement('div');
      sessionRow.className = 'session-row';
      const details = document.createElement('div');
      details.className = 'session-info';
      const title = actionButton(session.tab_title || t("untitled_tab","Untitled tab"), busy || !connected || !session.tabId, async () => {
        try { await rpc('workspace.control.activateTab', {sessionId:session.session_id}); }
        catch(error) { el('message').textContent=localizeError(error.message); }
      }, 'tab-title');
      title.title = session.tab_title || t("untitled_tab","Untitled tab");
      details.append(title);
      const siteId=originForTab(session.tab_url);
      sessionRow.append(details);
      if (session.user_action) {
        title.classList.add('waiting-user');
        title.setAttribute('aria-label', title.textContent + ' · ' + t('waiting_user','Waiting for user'));
        title.title = title.textContent + ' · ' + t('waiting_user','Waiting for user') + ': ' + session.user_action.message;
        sessionRow.append(iconButton('resume', busy || !connected, async () => {
          try {
            await rpc('workspace.control.resumeUser', {sessionId:session.session_id, requestId:session.user_action.request_id});
            lastSignature=''; refresh();
          } catch(error) { el('message').textContent=localizeError(error.message); }
        }, t("resume_agent","Resume agent")));
      }
      if (isCliWorkspaceName(workspace.name) && siteId) {
        const registered=currentSites.find(site=>site.id===siteId);
        const enabled=Boolean(registered);
        const toggle=iconButton('keepalive',busy||!connected||!canControlSites,async()=>{
          try {
            await rpc('workspace.control.site.toggle',{sessionId:session.session_id,enabled:!enabled});
            lastSignature='';refresh();
          } catch(error){el('message').textContent=localizeError(error.message);}
        },!canControlSites
          ? t("update_daemon","Update the running WebHelm daemon to manage Keep Alive sites")
          : enabled ? t("disable_keep_alive","Disable Keep Alive for this site") : t("enable_keep_alive","Enable Keep Alive for this site"),enabled);
        if (siteIsOffline(registered)) toggle.classList.add('site-offline');
        sessionRow.append(toggle);
      }
      if (session.tabId && (session.designActive || canEnableDesign)) {
        const designButton=iconButton('split',
          busy || !connected,async()=>{
            try {
              await rpc('workspace.control.design.toggle',{sessionId:session.session_id});
              lastSignature='';
              refresh();
            } catch(error){el('message').textContent=localizeError(error.message);}
          },session.designActive
          ? t("exit_design","Exit Design Mode: restore ChatGPT tab")
          : t("enter_design","Design Mode: split Session with active ChatGPT thread"),session.designActive);
        sessionRow.append(designButton);
      }
      sessionRow.append(iconButton('stop', busy || !connected,
        () => showConfirmation('stop', {sessionId:session.session_id}),
        t("stop_session","Stop Session")));
      row.append(sessionRow);
    }
    target.append(row);
  }
}

function renderQueue(items, busy, connected) {
  const signature=JSON.stringify({
    items:items.map(item=>[item.id,item.platform,item.group,item.title,item.url,item.state,item.attempts,item.created_at]),
    busy,connected,
  });
  if(signature===lastQueueSignature)return;
  lastQueueSignature=signature;
  const target=el('queue-list');
  target.hidden=!items.length;
  const grouped=new Map();
  for(const item of items) {
    const platform=String(item.platform||'Queue');
    const threadId=String(item.group||item.id);
    if(!grouped.has(platform))grouped.set(platform,new Map());
    const threads=grouped.get(platform);
    if(!threads.has(threadId))threads.set(threadId,[]);
    threads.get(threadId).push(item);
  }
  const activePlatforms=new Set(grouped.keys());
  const activeRows=new Set(items.map(item=>(item.platform||'Queue')+':'+item.id));
  for(const [key,row] of queueRows)if(!activeRows.has(key)){row.remove();queueRows.delete(key);}
  for(const [key,group] of queueThreadGroups)
    if(!grouped.has(key.split('\u0000')[0])||!grouped.get(key.split('\u0000')[0]).has(key.split('\u0000')[1])){
      group.remove();queueThreadGroups.delete(key);
    }
  for(const [key,group] of queueGroups)if(!activePlatforms.has(key)){
    group.remove();queueGroups.delete(key);
  }
  if(!items.length){target.replaceChildren();queueGroups.clear();queueThreadGroups.clear();queueRows.clear();return;}
  for(const [platform,threads] of grouped){
    let group=queueGroups.get(platform);
    if(!group){
      group=document.createElement('section');group.className='queue-platform';
      const heading=document.createElement('strong');heading.className='queue-platform-title';
      heading.textContent=platform==="Queue"?t("queue","Queue"):t("queue_heading","$1 Queue",platform);
      const list=document.createElement('div');list.className='queue-platform-threads';
      group.append(heading,list);queueGroups.set(platform,group);
    }
    const list=group.querySelector('.queue-platform-threads');
    for(const [threadId,entries] of threads){
      const threadKey=platform+'\u0000'+threadId;
      let thread=queueThreadGroups.get(threadKey);
      if(!thread){
        thread=document.createElement('section');thread.className='queue-thread';
        const link=document.createElement('a');link.className='queue-thread-link';
        link.textContent=threadId;
        link.addEventListener('click',async event=>{
          event.preventDefault();
          const queueId=thread.querySelector('.queue-row')?.dataset.queueId;
          if(!queueId)return;
          try{await rpc('workspace.control.openQueue',{queueId});}
          catch(error){el('message').textContent=localizeError(error.message);}
        });
        const rows=document.createElement('div');rows.className='queue-thread-rows';
        thread.append(link,rows);queueThreadGroups.set(threadKey,thread);
      }
      const link=thread.querySelector('.queue-thread-link');
      const url=entries.find(item=>item.url)?.url;
      if(connected&&url)link.href=url;
      else link.removeAttribute('href');
      link.title=threadId;
      const rows=thread.querySelector('.queue-thread-rows');
      for(const item of entries){
        const key=platform+':'+item.id;
        let row=queueRows.get(key);
        if(!row){
          row=document.createElement('div');row.className='queue-row';
          const info=document.createElement('div');info.className='queue-info';
          const title=document.createElement('span');title.className='queue-title';
          const meta=document.createElement('span');meta.className='queue-meta';
          const remove=actionButton('×',false,async()=>{
            try{
              const result=await rpc('workspace.control.queueCancel',{queueId:item.id});
              if(result.id)el('message').textContent=t("waiting_daemon","Waiting for WebHelm daemon…");
            }catch(error){el('message').textContent=localizeError(error.message);}
            refresh();
          },'queue-remove');
          info.append(title,meta);row.append(info,remove);queueRows.set(key,row);
        }
        const title=row.querySelector('.queue-title');
        title.textContent=item.title||t("queue_message","$1 message",platform);
        title.title=item.title||t("queue_message","$1 message",platform);
        row.dataset.queueId=item.id;
        row.dataset.state=item.state;
        const elapsed=formatQueueElapsed(item.created_at,queueOpenedAtSeconds);
        const attempts=Math.max(0,Number(item.attempts)||0);
        row.querySelector('.queue-meta').textContent='('+(elapsed??'–')+'/'+attempts+')';
        const remove=row.querySelector('.queue-remove');
        remove.disabled=busy||!connected;
        remove.title=t("queue_cancel","Cancel $1 (best effort before sending)",title.textContent);
        remove.setAttribute('aria-label',remove.title);
        if(row.parentElement!==rows)rows.append(row);
      }
      if(thread.parentElement!==list)list.append(thread);
    }
    if(group.parentElement!==target)target.append(group);
  }
}

async function refresh() {
  if (refreshRunning) return;
  refreshRunning = true;
  try {
    const state = await rpc('workspace.control.status');
    el('daemon-status').textContent = state.connected ? t("online","Online") : t("offline","Offline");
    el('daemon-status').className = `daemon-state ${state.connected ? 'online' : 'offline'}`;
    const busy = Boolean(state.request);
    selectedProfile=state.profile||'default';
    el('delete-profile').hidden=selectedProfile==='default';
    el('delete-profile').disabled=!state.connected||busy||!!state.sessionCount||!!state.queue?.length;
    canControlSites=Array.isArray(state.keptSites);
    canEnableDesign=Boolean(state.canEnableDesign);
    currentSites=await keptSitesWithTitles(chrome,await readKeptSites(chrome,state.keptSites));
    renderAddCandidate(canControlSites ? await keepAliveAddCandidate(chrome,currentSites) : null);
    renderKeptSites(currentSites,busy,state.connected);
    renderWorkspaces(await readMenuWorkspaces(chrome,state.workspaces || []),busy,state.connected);
    currentQueue=state.queue||[];
    queueBusy=busy;queueConnected=state.connected;
    renderQueue(currentQueue,busy,state.connected);
    el('confirm').disabled = !state.connected || busy || (chosen?.action==='profile-delete'&&(selectedProfile!==chosen.profile||!!state.sessionCount||!!state.queue?.length));
    if (busy) {
      el('message').textContent = t("applying_action","Applying WebHelm action…");
    } else if (state.lastResult) {
      el('message').textContent = state.lastResult.ok
        ? (state.lastResult.deleting ? t('deleting_profile','Deleting Profile…') : state.lastResult.resumed ? t('agent_resumed','User action acknowledged') : state.lastResult.queue_id ? '' : t("last_stopped","Last action: stopped $1 session(s).",state.lastResult.stoppedCount))
        : t("last_failed","Last action failed: $1",localizeError(state.lastResult.error));
    }
  } catch (error) {
    renderAddCandidate(null);
    el('delete-profile').disabled=true;
    el('confirm').disabled = true;
    el('daemon-status').textContent = t("offline","Offline");
    el('daemon-status').className = 'daemon-state offline';
    el('message').textContent = localizeError(error.message);
  } finally {
    refreshRunning = false;
  }
}

el('delete-profile').addEventListener('click',()=>showConfirmation('profile-delete',{profile:selectedProfile}));
el('cancel').addEventListener('click', () => {
  confirming = false;
  el('confirmation').hidden = true;
  refresh();
});
el('confirm').addEventListener('click', async () => {
  if (!confirming) return;
  el('confirm').disabled = true;
  try {
    const result = chosen.action==='profile-delete'?await rpc('workspace.control.profileDelete'):await rpc('workspace.control.requestStop', chosen);
    if (!result.id) throw new Error(t("missing_stop_id","Missing WebHelm stop request ID"));
    el('message').textContent = t("waiting_daemon","Waiting for WebHelm daemon…");
  } catch (error) {
    el('message').textContent = localizeError(error.message);
  } finally {
    confirming = false;
    el('confirmation').hidden = true;
      refresh();
  }
});

refresh();
setInterval(refresh, 1500);
