// Demo-only ordinary user Tab management: explicit prepare/cleanup may
// create and close a *recorded task-owned* temporary tab, never a user tab
// that existed before the recording or any leased/agent-owned tab.
const PREPARED_KEY = 'webhelm.demo.preparedTabs.v1';
function exactHttpsUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) throw Error('An exact HTTPS user Tab URL is required');
  const url = new URL(raw);
  if (url.protocol !== 'https:' || !url.hostname) throw Error('Only an exact HTTPS user Tab URL is supported');
  return url.href;
}
export async function demoUserTab({chromeApi,manager,control},args={}) {
  const action = args.action;
  if (!['status','verify','select','prepare','release'].includes(action)) throw Error('Unsupported Demo user Tab action');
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
  // Records survive service-worker suspension, but never an Extension reload.
  // Without the record, release must fail closed rather than close a user Tab.
  const storage=chromeApi.storage?.session;
  const saved=async()=>{
    if (!storage) throw Error('Demo-owned user Tab session storage unavailable');
    const value=(await storage.get(PREPARED_KEY))?.[PREPARED_KEY];
    return value && typeof value==='object' ? value : {};
  };
  const persist=async value=>storage.set({[PREPARED_KEY]:value});
  if (action==='release') {
    const id=args.tabId;
    if (!Number.isSafeInteger(id)||id<1)throw Error('A task-owned Demo Tab ID is required');
    const tracked=await saved();
    const previous=tracked[String(id)];
    if (!previous)throw Error('Refusing to close an unowned user Tab');
    const current=await chromeApi.tabs.get(id).catch(()=>null);
    if(current && (current.url!==previous.url || !(await isUserTab(current))))
      throw Error('Demo Tab changed identity or ownership; refuse to close it');
    if(current) await chromeApi.tabs.remove(id);
    delete tracked[String(id)];
    await persist(tracked);
    return {released:true,tab_id:id,closed:Boolean(current)};
  }
  const exact = exactHttpsUrl(args.url);
  if (action==='prepare') {
    if(!Number.isSafeInteger(last?.id))
      throw Error('No managed Chrome normal window available for Demo prepare');
    if(!focused) {
      // Explicit Demo prepare is authorized to bring the owned ordinary
      // presentation Tab to the foreground; ordinary background Sessions
      // must NEVER call this path or change the user's active window.
      await chromeApi.windows.update(last.id,{focused:true});
      const actual=await chromeApi.windows.getLastFocused({windowTypes:['normal']});
      if(actual?.id!==last.id||actual.focused!==true)
        throw Error('Could not focus managed Chrome window for explicit Demo prepare');
    }
    const tracked=await saved();
    for(const [key,record] of Object.entries(tracked)){
      if(record?.url!==exact)continue;
      const existing=await chromeApi.tabs.get(Number(key)).catch(()=>null);
      if(existing?.url===exact && await isUserTab(existing)){
        await chromeApi.tabs.update(existing.id,{active:true});
        await chromeApi.windows.update(existing.windowId,{focused:true});
        return {prepared:true,reused:true,tab_id:existing.id,window_id:existing.windowId,url:exact};
      }
      delete tracked[key];
    }
    // Only this newly created tab is eligible for later release. Neither
    // Session tabs nor unrelated preexisting user tabs can be closed.
    const created=await chromeApi.tabs.create({windowId:last.id,url:exact,active:true});
    if(!Number.isSafeInteger(created?.id)||!Number.isSafeInteger(created?.windowId)) {
      throw Error('Cannot confirm newly prepared Demo Tab');
    }
    tracked[String(created.id)]={url:exact,window_id:created.windowId};
    await persist(tracked);
    return {prepared:true,reused:false,tab_id:created.id,window_id:created.windowId,
      url:exact,physical_screen_unlocked:'CHECK_WITH_NEO_APP_DEMO'};
  }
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
