// Daemon-only, read-only/status + explicit exact-URL user Tab selection.
// This is not a WebHelm Session helper: it can never lease, navigate or
// close any user Tab and cannot activate agent-owned Workspace Tabs.
function exactHttpsUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) throw Error('An exact HTTPS user Tab URL is required');
  const url = new URL(raw);
  if (url.protocol !== 'https:' || !url.hostname) throw Error('Only an exact HTTPS user Tab URL is supported');
  return url.href;
}
export async function demoUserTab({chromeApi,manager,control},args={}) {
  const action = args.action;
  if (!['status','verify','select'].includes(action)) throw Error('Unsupported Demo user Tab action');
  const state = await control.status();
  if (!state.connected) throw Error('WebHelm extension is disconnected from Runtime');
  const leased = new Set((state.sessions || []).flatMap(s => Array.isArray(s.tabIds) ? s.tabIds : [s.tabId])
    .filter(id => Number.isSafeInteger(id)));
  async function isUserTab(tab) {
    if (!Number.isSafeInteger(tab?.id) || !Number.isSafeInteger(tab?.windowId) ||
        leased.has(tab.id) || manager.isOwnedTab(tab) ||
        manager.designCompanionTabIds?.has(tab.id) ||
        tab.url?.startsWith('chrome-extension://')) return false;
    if (Number.isInteger(tab.groupId) && tab.groupId >= 0) {
      const group = await chromeApi.tabGroups.get(tab.groupId).catch(()=>null);
      if (group?.title && (await manager.configuredWorkspace(group.title))?.entry) return false;
    }
    return true;
  }
  const last = await chromeApi.windows.getLastFocused({windowTypes:['normal']});
  const focused = last?.focused === true;
  const active = focused ? (await chromeApi.tabs.query({windowId:last.id,active:true}))[0] : null;
  const visible = active && await isUserTab(active) ? active : null;
  if (action === 'status') {
    return {focused_user_tab:Boolean(visible),tab_id:visible?.id ?? null,
      window_id:visible?.windowId ?? null,url:visible?.url ?? null,
      title:visible?.title ?? null,chrome_window_focused:focused};
  }
  const exact = exactHttpsUrl(args.url);
  if (action === 'verify') {
    return {match:visible?.url === exact,focused_user_tab:Boolean(visible),
      tab_id:visible?.id ?? null,url:visible?.url ?? null,chrome_window_focused:focused};
  }
  const matches = (await chromeApi.tabs.query({})).filter(t=>{
    try { return new URL(t.url).href === exact; } catch { return false; }
  });
  if (matches.length !== 1) throw Error(matches.length
    ? 'User Tab URL is ambiguous; select an exact unique URL'
    : 'No existing user Tab matches the exact URL; open it manually first');
  const target = matches[0];
  if (!(await isUserTab(target))) throw Error('Cannot activate a managed, leased or Design Mode Tab');
  await chromeApi.tabs.update(target.id,{active:true});
  await chromeApi.windows.update(target.windowId,{focused:true});
  // Read back the actual Tab/Window after activation, not just API success.
  const actual = await chromeApi.tabs.get(target.id);
  const front = await chromeApi.windows.getLastFocused({windowTypes:['normal']});
  const final = (await chromeApi.tabs.query({windowId:target.windowId,active:true}))[0];
  if (!actual.active || front?.id !== target.windowId || !front.focused ||
      final?.id !== target.id || final.url !== exact || !(await isUserTab(final))) {
    throw Error('Could not verify user Tab focus after activation');
  }
  return {selected:true,tab_id:target.id,window_id:target.windowId,url:exact,
    chrome_window_focused:true,physical_screen_unlocked:'CHECK_WITH_NEO_APP_DEMO'};
}
