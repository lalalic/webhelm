import {isCliWorkspaceName} from './workspace-names.mjs';
import {showSessionTab} from './workspace-summary.mjs';
import {sitePage, activeKeepAliveTab, setKeptSite, listKeptSites, sitesWithStatus, reportKeptSite, rememberKeptSiteTitles} from "./site-registry.mjs";
function validTabId(tabId) { return Number.isSafeInteger(tabId) && tabId > 0; }
function validateQueueUrl(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || !parsed.hostname) throw Error('Queue target must be an HTTPS URL');
  return parsed.href;
}

export function createControlRpc({control, manager, design=null, activity=null, summarizeWorkspaces, scheduleBadge, chromeApi=globalThis.chrome ?? control.chrome}) {
  return async function controlRpc(method, args = {}) {
    switch (method) {
      case "workspace.control.status": {
        if (design) await design.reconcile();
        const state = await control.status();
        const summary = summarizeWorkspaces((await manager.list()).workspaces, state.sessions);
        const workspaces = await Promise.all(summary.workspaces.map(async workspace => ({
          ...workspace,
          sessions: (await Promise.all(workspace.sessions.map(async session => {
            if (!validTabId(session.tabId)) return session;
            try {
              const tab = await chromeApi.tabs.get(session.tabId);
              return {...session, tab_title: tab.title || 'Untitled tab', tab_url:tab.url || '', designActive:design?.hasSession(session.session_id) || false};
            } catch { return {...session, tabId:null}; }
          }))).filter(session => !validTabId(session.tabId) ||
            showSessionTab(session.tab_url, chromeApi.runtime?.getURL?.('helm.html'), manager.persistentIdleOrigin)),
        })));
        const activeTab = await design?.resolveTab({active:true}).catch(()=>null);
        const canEnableDesign=activeTab && !state.sessions.some(s=>s.tabId===activeTab.tab_id);
        // Backfill legacy registrations even if a matching tab was already
        // loaded before this worker started.
        if(chromeApi.storage?.local && chromeApi.tabs?.query) {
          const tabs=await chromeApi.tabs.query({}).catch(()=>[]);
          await rememberKeptSiteTitles(chromeApi,tabs);
        }
        return {...state,...summary,canEnableDesign:Boolean(canEnableDesign),
          workspaces:workspaces.filter(workspace => workspace.showInMenu !== false),
          keptSites:chromeApi.storage?.local ? await sitesWithStatus(chromeApi) : []};
      }
      case "workspace.control.design.toggle": {
        if (!design) throw Error("Design Mode unavailable");
        // Popup invocation is explicitly user-initiated. Disabling the pair
        // must work even when the user has switched to another Tab or window.
        if(design.hasSession(args.sessionId))return design.toggle(args.sessionId);
        const peer=await design.resolveTab({active:true});
        return design.toggle(args.sessionId,peer.tab_id);
      }
      case "workspace.control.design.enable": {
        if (!design) throw Error("Design Mode unavailable");
        return design.enableSession(args.sessionId,args.tabId);
      }
      case "workspace.control.design.resolve":
        if (!design) throw Error('Design Mode unavailable');
        return design.resolveTab(args);
      case "workspace.control.design.bind":
        if (!design) throw Error('Design Mode unavailable');
        return design.bindSession(args.sessionId,args.tabId,args.expectedUrl??null);
      case "workspace.control.design.unbind":
        if (!design) throw Error('Design Mode unavailable');
        return design.unbind(args.sessionId);
      case "workspace.control.design.bindings":
        return design?.bindings()||[];
      case "workspace.control.design.disable": {
        if (!design) throw Error("Design Mode unavailable");
        return design.closeSession(args.sessionId);
      }
      case "workspace.control.design.sessions": {
        if (!design) return [];
        await design.reconcile();
        return design.activeSessionIds();
      }
      case "workspace.control.design.records": {
        if (!design) return [];
        await design.reconcile();
        return design.allSessionIds();
      }
      case "workspace.control.design.closeSession": {
        if (!design) return {active:false};
        return design.closeSession(args.sessionId);
      }
      case "workspace.control.activateTab": {
        const state = await control.status();
        if (!state.connected) throw Error('WebHelm daemon is not responding');
        const session = state.sessions.find(s => s.session_id === args.sessionId);
        if (!session || !validTabId(session.tabId)) throw Error('Session tab is no longer active');
        const tab = await chromeApi.tabs.get(session.tabId);
        await chromeApi.tabs.update(tab.id,{active:true});
        await chromeApi.windows.update(tab.windowId,{focused:true});
        return {ok:true};
      }
      case "workspace.control.openQueue": {
        const state = await control.status();
        if (!state.connected) throw Error('WebHelm daemon is not responding');
        const item = state.queue.find(item => item.id === args.queueId);
        if (!item || typeof item.url !== 'string') throw Error('Queue entry no longer available');
        const url = validateQueueUrl(item.url);
        const existing = (await chromeApi.tabs.query({})).find(tab => {
          try { return new URL(tab.url).href === url; } catch { return false; }
        });
        if (existing) {
          await chromeApi.tabs.update(existing.id,{active:true});
          await chromeApi.windows.update(existing.windowId,{focused:true});
          return {ok:true,tabId:existing.id,focused:true};
        }
        const opened = await chromeApi.tabs.create({url, active:true});
        return {ok:true,tabId:opened.id,opened:true};
      }
      case "workspace.control.site.toggle": {
        const state = await control.status();
        if (!state.connected) throw Error('WebHelm daemon is not responding');
        const session = state.sessions.find(s => s.session_id === args.sessionId);
        if (!session || !validTabId(session.tabId)) throw Error('Session tab is no longer leased');
        if (!isCliWorkspaceName(session.workspace))
          throw Error('Keep Alive can be enabled only from a WebHelm Session');
        const tab = await chromeApi.tabs.get(session.tabId);
        const result = await setKeptSite(chromeApi,tab.url || '',Boolean(args.enabled),tab.title);
        scheduleBadge();
        return result;
      }
      case "workspace.control.site.addActive": {
        // Resolve the real foreground tab in the worker, not a caller-supplied URL.
        const tab = await activeKeepAliveTab(chromeApi);
        if (!tab || tab.id !== args.tabId || tab.origin !== args.origin || tab.url !== args.url)
          throw Error('Active HTTPS tab changed; reopen the Keep Alive menu');
        const sites = await listKeptSites(chromeApi);
        if (sites.some(site => site.id === tab.origin)) return {id:tab.origin,enabled:true,sites};
        const result = await setKeptSite(chromeApi,tab.url,true,tab.title);
        scheduleBadge();
        return result;
      }
      case "workspace.control.site.remove": {
        const site = (await listKeptSites(chromeApi)).find(s => s.id === args.siteId);
        if (!site) throw Error('Keep Alive site is no longer registered');
        const result = await setKeptSite(chromeApi,site.url,false);
        scheduleBadge();
        return result;
      }
      case "workspace.control.site.open": {
        const site = (await listKeptSites(chromeApi)).find(s => s.id === args.siteId);
        if (!site) throw Error('Keep Alive site is no longer registered');
        const url = sitePage(site.url);
        const daemon = await control.status();
        const leasedIds = new Set(daemon.connected ? daemon.sessions.flatMap(session =>
          Array.isArray(session.tabIds) ? session.tabIds : [session.tabId]) : []);
        // Never hand a human-login operation an active agent-owned leased Tab.
        const existing = daemon.connected && (await chromeApi.tabs.query({})).find(tab => {
          if (leasedIds.has(tab.id)) return false;
          try { return sitePage(tab.url) === url; } catch { return false; }
        });
        if (existing) {
          await chromeApi.tabs.update(existing.id,{active:true});
          await chromeApi.windows.update(existing.windowId,{focused:true});
          return {ok:true,tabId:existing.id,focused:true};
        }
        const opened = await chromeApi.tabs.create({url,active:true});
        return {ok:true,tabId:opened.id,opened:true};
      }
      case "workspace.control.site.resume": {
        const site = (await listKeptSites(chromeApi)).find(s => s.id === args.siteId);
        if (!site) throw Error('Keep Alive site is no longer registered');
        const result = await setKeptSite(chromeApi,site.url,true,site.title);
        scheduleBadge();
        return result;
      }
      // Daemon-only control RPCs, unavailable to extension pages.
      case "workspace.control.site.list":
        return sitesWithStatus(chromeApi);
      case "workspace.control.site.report": {
        const result = await reportKeptSite(chromeApi,args);
        if (result.ok) scheduleBadge();
        return result;
      }
      case "workspace.control.profileDelete":
        return control.requestProfileDelete();
      case "workspace.control.requestStop":
        return control.requestStop(args.action, args.sessionId, args.workspace);
      case "workspace.control.queueCancel":
        return control.requestQueueCancel(args.queueId);
      case "workspace.control.heartbeat":
        return control.heartbeat(args.sessions, args.queue,args.profile);
      case "workspace.control.poll": {
        const result = await control.poll(args.sessions, args.queue,args.profile);
        scheduleBadge();
        // One existing poll carries both mailbox commands and a small
        // read-only activity sample; no extra Extension RPC is needed.
        if(!activity)return result;
        const footprint=await activity.snapshot().catch(()=>null);
        return {pendingAction:result,footprint};
      }
      case "workspace.control.complete":
        return control.complete(args.id, args.response);
      default:
        throw new Error("Unknown workspace control method");
    }
  };
}
