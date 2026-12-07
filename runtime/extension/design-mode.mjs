// Optional, user-initiated Chrome Split View pairing for an existing WebHelm
// Session and the user's existing ChatGPT thread tab. Never adopt the chat tab
// as an agent Session, navigate it or close it.
const KEY = 'webhelm.design-mode.v1';

export function isChatThread(url) {
  try {
    const u = new URL(url);
    return ['chatgpt.com', 'chat.openai.com'].includes(u.hostname) &&
      /^\/(?:g\/[^/]+\/)?c\/[a-z0-9-]+\/?$/i.test(u.pathname);
  } catch { return false; }
}

function validId(id) { return Number.isSafeInteger(id) && id >= 0; }
function isMissingTab(error) { return /No tab with id|Invalid tab ID|No window with id/i.test(String(error?.message || error)); }

// Only pair the user's currently active ChatGPT conversation, never guess
// among background or recently visited threads.
export async function activeChatThread(chromeApi) {
  const window = await chromeApi.windows.getLastFocused({windowTypes:['normal']});
  if (!window || !validId(window.id)) return null;
  const tabs = await chromeApi.tabs.query({windowId:window.id,active:true});
  return tabs.find(tab => isChatThread(tab.url)) || null;
}

// Remember the exact previously interacted-with ChatGPT tab for delayed design
// starts; validate its current URL so a reused tab cannot be misidentified.
export async function recentChatThread(chromeApi, now=Date.now()) {
  const saved=(await chromeApi.storage.session.get('webhelm.browser-activity.v1'))['webhelm.browser-activity.v1'];
  if(!saved || !Number.isSafeInteger(saved.last_chatgpt_at) ||
     saved.last_chatgpt_at>now || now-saved.last_chatgpt_at>30*60*1000 ||
     !Number.isSafeInteger(saved.last_chatgpt_tab_id))return null;
  const tab=await chromeApi.tabs.get(saved.last_chatgpt_tab_id).catch(()=>null);
  if(!tab || !isChatThread(tab.url) ||
     new URL(tab.url).pathname.split('/').filter(Boolean).at(-1)!==saved.last_chatgpt_thread_id)return null;
  return tab;
}


export class DesignMode {
  constructor(chromeApi, manager, control) {
    this.chrome = chromeApi;
    this.manager = manager;
    this.control = control;
    this.records = new Map();
    this.serial = Promise.resolve();
    this.ready = this.load();
  }

  async load() {
    // storage.session is cleared when Chrome reloads an unpacked Extension.
    // The original tab location must survive Extension reloads and updates.
    const persisted = (await this.chrome.storage.local.get(KEY))[KEY];
    const legacy = persisted === undefined
      ? (await this.chrome.storage.session.get(KEY))[KEY] : undefined;
    const saved = persisted ?? legacy ?? {};
    for (const [id, value] of Object.entries(saved)) {
      if (!value || !validId(value.chatTabId) || !validId(value.agentTabId)) continue;
      this.records.set(id, value);
      this.manager.designCompanionTabIds.add(value.chatTabId);
      if (validId(value.groupId)) this.manager.designActiveGroupIds.add(value.groupId);
    }
    if (legacy !== undefined) await this.save();
  }

  async save() {
    await this.chrome.storage.local.set({[KEY]:Object.fromEntries(this.records)});
  }

  hasSession(sessionId) { return this.records.has(sessionId); }
  activeSessionIds() { return [...this.records].filter(([,r]) => r.state === 'active').map(([id]) => id); }
  allSessionIds() { return [...this.records.keys()]; }

  serialize(fn) {
    const result = this.serial.then(fn);
    this.serial = result.catch(() => {});
    return result;
  }

  async toggle(sessionId) {
    await this.ready;
    return this.serialize(async () => {
      await this.reconcileState();
      return this.records.has(sessionId) ? this.disable(sessionId) : this.enable(sessionId);
    });
  }

  async enableSession(sessionId) {
    await this.ready;
    return this.serialize(async () => {
      await this.reconcileState();
      const record=this.records.get(sessionId);
      if(record) {
        if(record.state!=='active') throw Error('Design Mode restore is pending; cannot enable');
        return {active:true,sessionId,alreadyActive:true};
      }
      return this.enable(sessionId);
    });
  }

  async enable(sessionId) {
    if (typeof this.chrome.tabs.createSplit !== 'function' || typeof this.chrome.tabs.unsplit !== 'function')
      throw Error('Design Mode requires Chrome 155+ Split View APIs');
    const daemon = await this.control.status();
    if (!daemon.connected) throw Error('WebHelm daemon is offline');
    const session = daemon.sessions.find(s => s.session_id === sessionId);
    if (!session || !validId(session.tabId)) throw Error('Session tab not found');
    const agent = await this.chrome.tabs.get(session.tabId);
    if (!validId(agent.groupId) || !validId(agent.windowId))
      throw Error('Agent Session has no managed Chrome tab group');
    if (validId(agent.splitViewId) && agent.splitViewId !== -1)
      throw Error('Agent tab is already in a Split View');
    if (agent.pinned) throw Error('Pinned Session tabs are not supported');

    const chat = await activeChatThread(this.chrome) || await recentChatThread(this.chrome);
    if (!chat) throw Error('No recently interacted ChatGPT conversation tab on this node');
    const leased = new Set(daemon.sessions.flatMap(s => Array.isArray(s.tabIds) ? s.tabIds : [s.tabId]));
    if (leased.has(chat.id) || [...this.records.values()].some(r => r.chatTabId === chat.id) ||
        (validId(chat.splitViewId) && chat.splitViewId !== -1) || chat.pinned)
      throw Error('ChatGPT tab is already owned, split or pinned');
    const allTabs = await this.chrome.tabs.query({});
    const group = chat.groupId >= 0
      ? await this.chrome.tabGroups.get(chat.groupId).catch(() => null) : null;
    const agentGroup = await this.chrome.tabGroups.get(agent.groupId);
    const original = {
      windowId:chat.windowId, index:chat.index, groupId:chat.groupId,
      group:group ? {title:group.title, color:group.color, collapsed:group.collapsed} : null,
    };
    const record = {
      sessionId, agentTabId:agent.id, chatTabId:chat.id, groupId:agent.groupId,
      agentGroupCollapsed:agentGroup.collapsed, original, state:'preparing',
      splitViewId:null, placeholderTabId:null,
    };
    this.records.set(sessionId,record);
    this.manager.designCompanionTabIds.add(chat.id);
    this.manager.designActiveGroupIds.add(agent.groupId);
    await this.save();
    try {
      if (chat.windowId !== agent.windowId) {
        const windowTabs = allTabs.filter(t => t.windowId === chat.windowId);
        // Keep the original window alive so restoring this exact tab remains possible.
        if (windowTabs.length === 1) {
          const placeholder = await this.chrome.tabs.create({
            windowId: chat.windowId, url:'about:blank', active:false,
          });
          record.placeholderTabId = placeholder.id;
          await this.save();
        }
        await this.chrome.tabs.move(chat.id,{windowId:agent.windowId,index:agent.index+1});
      }
      await this.chrome.tabs.group({groupId:agent.groupId,tabIds:[chat.id]});
      const currentAgent = await this.chrome.tabs.get(agent.id);
      await this.chrome.tabs.move(chat.id,{index:currentAgent.index+1});
      const left = await this.chrome.tabs.get(agent.id);
      const right = await this.chrome.tabs.get(chat.id);
      if (left.windowId !== right.windowId || left.groupId !== right.groupId ||
          right.index !== left.index+1)
        throw Error('Chrome could not place ChatGPT adjacent to the Session tab');
      await this.chrome.tabGroups.update(agent.groupId,{collapsed:false});
      record.splitViewId = await this.chrome.tabs.createSplit([agent.id,chat.id]);
      record.state='active';
      await this.save();
      await this.chrome.tabs.update(chat.id,{active:true});
      await this.chrome.windows.update(agent.windowId,{focused:true});
      return {active:true,sessionId,agentTabId:agent.id,chatTabId:chat.id,splitViewId:record.splitViewId};
    } catch (error) {
      try { await this.disable(sessionId); }
      catch (recovery) { throw Error(error.message + '; restore failed: ' + recovery.message); }
      throw error;
    }
  }

  async restoreChat(record) {
    const id=record.chatTabId, original=record.original;
    let chat;
    try { chat=await this.chrome.tabs.get(id); }
    catch(error) { if (isMissingTab(error)) return; throw error; }

    if (validId(chat.splitViewId) && chat.splitViewId !== -1) {
      await this.chrome.tabs.unsplit(chat.splitViewId);
    } else if (validId(record.splitViewId)) {
      await this.chrome.tabs.unsplit(record.splitViewId).catch(()=>{});
    }
    chat=await this.chrome.tabs.get(id);
    // Orphan splits created before persistence was fixed have no known prior
    // window/group/index. Never guess or move the user's ChatGPT tab.
    if (!original) {
      if (chat.groupId === record.groupId) await this.chrome.tabs.ungroup([id]);
      return;
    }
    if (chat.groupId >= 0) await this.chrome.tabs.ungroup([id]);
    if (validId(original.windowId)) {
      const windowExists = await this.chrome.windows.get(original.windowId).then(()=>true,()=>false);
      if (windowExists) await this.chrome.tabs.move(id,{
        windowId:original.windowId,index:Math.max(0,original.index),
      });
    }
    if (original.groupId >= 0 && original.group) {
      const oldGroup = await this.chrome.tabGroups.get(original.groupId).catch(()=>null);
      const groupId = oldGroup
        ? await this.chrome.tabs.group({groupId:oldGroup.id,tabIds:[id]})
        : await this.chrome.tabs.group({tabIds:[id]});
      if (!oldGroup) await this.chrome.tabGroups.update(groupId,original.group);
      await this.chrome.tabs.move(id,{index:Math.max(0,original.index)});
    }
    if (validId(record.placeholderTabId)) {
      await this.chrome.tabs.remove(record.placeholderTabId).catch(()=>{});
    }
  }

  async disable(sessionId) {
    const record=this.records.get(sessionId);
    if (!record) return {active:false,sessionId};
    try {
      await this.restoreChat(record);
    } catch (error) {
      // Keep the recovery record and companion protection for the next attempt.
      record.state='restore-failed';
      await this.save();
      throw error;
    }
    this.records.delete(sessionId);
    this.manager.designCompanionTabIds.delete(record.chatTabId);
    if (![...this.records.values()].some(r => r.groupId === record.groupId))
      this.manager.designActiveGroupIds.delete(record.groupId);
    await this.save();
    if (validId(record.groupId) && !this.manager.designActiveGroupIds.has(record.groupId)) {
      await this.chrome.tabGroups.update(record.groupId,
        {collapsed:Boolean(record.agentGroupCollapsed)}).catch(()=>{});
    }
    return {active:false,sessionId,chatTabId:record.chatTabId,restored:true};
  }

  async closeSession(sessionId) {
    await this.ready;
    return this.serialize(()=>this.disable(sessionId));
  }

  async reconcileState() {
    const daemon=await this.control.status();
    if (!daemon.connected) return;
    const live=new Set(daemon.sessions.map(s=>s.session_id));
    for (const id of [...this.records.keys()]) {
      if (!live.has(id)) await this.disable(id).catch(()=>{});
    }
    const tabs=await this.chrome.tabs.query({});
    const byId=new Map(tabs.map(tab=>[tab.id,tab]));
    // Chrome may unsplit a pair outside WebHelm. Restore its original layout
    // and stop renewing that Session rather than showing a stale Exit button.
    for (const [id, record] of [...this.records]) {
      const agent=byId.get(record.agentTabId), chat=byId.get(record.chatTabId);
      const together=agent && chat && validId(agent.splitViewId) &&
        agent.splitViewId!==-1 && agent.splitViewId===chat.splitViewId;
      if (live.has(id) && record.state==='active' && !together)
        await this.disable(id).catch(()=>{});
      else if (live.has(id) && together && record.state==='preparing') {
        record.state='active';
        record.splitViewId=agent.splitViewId;
        await this.save();
      }
    }
    // Older Extension versions stored only ephemeral state. Adopt an intact,
    // already-split pair only when a *live* WebHelm Session owns one pane and
    // the other is an actual ChatGPT thread in the same window and group.
    for (const session of daemon.sessions) {
      if (this.records.has(session.session_id)) continue;
      const agent=byId.get(session.tabId);
      if (!agent || !validId(agent.groupId) || agent.groupId<0 ||
          !validId(agent.splitViewId) || agent.splitViewId===-1) continue;
      const candidates=tabs.filter(tab=>tab.id!==agent.id &&
        tab.windowId===agent.windowId && tab.groupId===agent.groupId &&
        tab.splitViewId===agent.splitViewId && isChatThread(tab.url) &&
        !this.manager.designCompanionTabIds.has(tab.id));
      if (candidates.length!==1) continue;
      const chat=candidates[0];
      this.records.set(session.session_id,{
        sessionId:session.session_id,agentTabId:agent.id,chatTabId:chat.id,
        groupId:agent.groupId,agentGroupCollapsed:false,original:null,
        state:'active',splitViewId:agent.splitViewId,placeholderTabId:null,
        adopted:true,
      });
      this.manager.designCompanionTabIds.add(chat.id);
      this.manager.designActiveGroupIds.add(agent.groupId);
      await this.save();
    }
  }

  async reconcile() {
    await this.ready;
    return this.serialize(()=>this.reconcileState());
  }
}
