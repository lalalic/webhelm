// Platform-agnostic native Chrome Split View binding. The caller supplies
// the two exact Tab IDs; WebHelm never guesses an AI chat or conversation.
// Preserve existing Session-associated records across Extension upgrades.
const KEY = 'webhelm.design-mode.v1';

function validId(id) { return Number.isSafeInteger(id) && id >= 0; }
function isMissingTab(error) { return /No tab with id|Invalid tab ID|No window with id/i.test(String(error?.message || error)); }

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
  activeSessionIds() { return [...this.records].filter(([,r]) => r.sessionId && r.state === 'active').map(([id]) => id); }
  allSessionIds() { return [...this.records].filter(([,r]) => r.sessionId).map(([id]) => id); }
  bindings() { return [...this.records].map(([bindingId,r]) => ({
    binding_id:bindingId,tab1_id:r.agentTabId,tab2_id:r.chatTabId,
    ...(r.sessionId?{session_id:r.sessionId}:{}),state:r.state,
  })); }

  serialize(fn) {
    const result = this.serial.then(fn);
    this.serial = result.catch(() => {});
    return result;
  }

  async toggle(sessionId,peerTabId) {
    await this.ready;
    return this.serialize(async () => {
      await this.reconcileState();
      return this.records.has(sessionId) ? this.disable(sessionId) : this.enable(sessionId,peerTabId);
    });
  }

  async enableSession(sessionId,peerTabId) {
    await this.ready;
    return this.serialize(async () => {
      await this.reconcileState();
      const record=this.records.get(sessionId);
      if(record) {
        if(record.state!=='active') throw Error('Design Mode restore is pending; cannot enable');
        if(record.chatTabId!==peerTabId)throw Error('Session is already bound to another Tab');
        return {active:true,sessionId,binding_id:sessionId,alreadyActive:true};
      }
      return this.enable(sessionId,peerTabId);
    });
  }

  async bindTabs(tab1Id,tab2Id,expectedUrl=null) {
    await this.ready;
    return this.serialize(async()=>{
      await this.reconcileState();
      if(!validId(tab1Id)||!validId(tab2Id)||tab1Id===tab2Id)
        throw Error('Two distinct Chrome Tab IDs are required');
      const daemon=await this.control.status();
      if(!daemon.connected)throw Error('WebHelm daemon is offline');
      const session=daemon.sessions.find(s=>s.tabId===tab1Id);
      if(session&&this.records.has(session.session_id)){
        const existing=this.records.get(session.session_id);
        if(existing.chatTabId===tab2Id&&existing.state==='active'){
          if(expectedUrl!==null) {
            const tab=await this.chrome.tabs.get(tab2Id);
            if(new URL(tab.url).href!==new URL(expectedUrl).href)
              throw Error('Companion Tab navigated since identity resolution; resolve again');
          }
          return {active:true,binding_id:session.session_id,tab1_id:tab1Id,tab2_id:tab2Id,alreadyActive:true};
        }
        throw Error('Session Tab already belongs to another binding');
      }
      return this.enable(session?.session_id||null,tab2Id,tab1Id,expectedUrl);
    });
  }

  async unbind(bindingId) {
    await this.ready;
    return this.serialize(()=>this.disable(bindingId));
  }

  // Read-only Chrome Tab resolution. Exact URL matching and non-ambiguous
  // results are required; platform-specific conversation identity is external.
  async resolveTab({active=false,url=null,sessionId=null}={}) {
    let tabs;
    if(sessionId){
      const daemon=await this.control.status();
      const session=daemon.sessions.find(s=>s.session_id===sessionId);
      if(!daemon.connected||!session||!validId(session.tabId))
        throw Error('No active WebHelm Session for this Profile');
      tabs=[await this.chrome.tabs.get(session.tabId)];
    }else if(active){
      const win=await this.chrome.windows.getLastFocused({windowTypes:['normal']});
      tabs=win?.focused===false?[]:await this.chrome.tabs.query({windowId:win.id,active:true});
    }else if(url){
      const exact=new URL(url).href;
      if(!/^https?:$/.test(new URL(exact).protocol))throw Error('Resolve requires an HTTP(S) URL');
      tabs=(await this.chrome.tabs.query({})).filter(tab=>{
        try{return new URL(tab.url).href===exact}catch{return false}
      });
    }else throw Error('Resolve requires --active, --url or --session');
    if(tabs.length!==1)throw Error(tabs.length?'Tab identity is ambiguous':'Matching Tab was not found');
    const tab=tabs[0];
    return {tab_id:tab.id,window_id:tab.windowId,group_id:tab.groupId,active:Boolean(tab.active)};
  }

  // A live WebHelm Session provides an owned anchor Tab. With two ordinary
  // tabs, bind them using a temporary Chrome group and restore both later.
  async enable(sessionId,peerTabId,anchorTabId=null,expectedUrl=null) {
    if(typeof this.chrome.tabs.createSplit!=='function'||typeof this.chrome.tabs.unsplit!=='function')
      throw Error('Design Mode requires Chrome 155+ Split View APIs');
    if(!validId(peerTabId))throw Error('Explicit companion Chrome Tab ID is required');
    const daemon=await this.control.status();
    if(!daemon.connected)throw Error('WebHelm daemon is offline');
    const session=sessionId?daemon.sessions.find(s=>s.session_id===sessionId):null;
    if(sessionId&&(!session||!validId(session.tabId)))throw Error('Session Tab not found');
    const agent=await this.chrome.tabs.get(session?session.tabId:anchorTabId);
    if(!validId(agent.windowId)||agent.pinned||
       (validId(agent.splitViewId)&&agent.splitViewId!==-1))
      throw Error('First Tab is unavailable, pinned or already in Split View');
    if(agent.id===peerTabId)throw Error('Cannot bind a Tab to itself');
    const chat=await this.chrome.tabs.get(peerTabId);
    if(expectedUrl!==null) {
      let normalized;
      try{normalized=new URL(expectedUrl).href}catch{throw Error('Expected companion URL is invalid')}
      if(new URL(chat.url).href!==normalized)
        throw Error('Companion Tab navigated since identity resolution; resolve again');
    }
    if(chat.pinned || (validId(chat.splitViewId)&&chat.splitViewId!==-1))
      throw Error('Second Tab is pinned or already in Split View');
    const leased=new Set(daemon.sessions.flatMap(s=>Array.isArray(s.tabIds)?s.tabIds:[s.tabId]));
    if(leased.has(chat.id)||[...this.records.values()].some(r=>r.chatTabId===chat.id||r.agentTabId===chat.id))
      throw Error('Second Tab is already owned by a Session or Split View');
    if(!sessionId&&leased.has(agent.id))throw Error('First Tab has a Session; bind through its primary Tab');
    if([...this.records.values()].some(r=>r.agentTabId===agent.id))
      throw Error('First Tab is already bound');

    // Never move another WebHelm-owned Tab out of its managed pool.
    const agentGroup=agent.groupId>=0?await this.chrome.tabGroups.get(agent.groupId).catch(()=>null):null;
    const peerGroup=chat.groupId>=0?await this.chrome.tabGroups.get(chat.groupId).catch(()=>null):null;
    if(!sessionId && (this.manager.isOwnedTab(agent)||
       (agentGroup?.title&&(await this.manager.configuredWorkspace(agentGroup.title)).entry)))
      throw Error('First Tab is managed by WebHelm but has no active Session');
    if(this.manager.isOwnedTab(chat)||
       (peerGroup?.title&&(await this.manager.configuredWorkspace(peerGroup.title)).entry))
      throw Error('Second Tab is managed by WebHelm; choose a user-owned Tab');

    const allTabs=await this.chrome.tabs.query({});
    const original={
      windowId:chat.windowId,index:chat.index,groupId:chat.groupId,
      group:peerGroup?{title:peerGroup.title,color:peerGroup.color,collapsed:peerGroup.collapsed}:null,
    };
    const createdGroup=agent.groupId<0;
    const key=sessionId||'pair:'+crypto.randomUUID();
    const record={
      sessionId:sessionId||null,agentTabId:agent.id,chatTabId:chat.id,
      groupId:agent.groupId,agentGroupCollapsed:agentGroup?.collapsed??false,
      createdGroup,original,state:'preparing',splitViewId:null,placeholderTabId:null,
    };
    this.records.set(key,record);
    this.manager.designCompanionTabIds.add(chat.id);
    if(validId(agent.groupId))this.manager.designActiveGroupIds.add(agent.groupId);
    await this.save();
    try {
      if(chat.windowId!==agent.windowId){
        const windowTabs=allTabs.filter(t=>t.windowId===chat.windowId);
        if(windowTabs.length===1){
          const placeholder=await this.chrome.tabs.create({windowId:chat.windowId,url:'about:blank',active:false});
          record.placeholderTabId=placeholder.id;
          await this.save();
        }
        await this.chrome.tabs.move(chat.id,{windowId:agent.windowId,index:agent.index+1});
      }
      if(createdGroup){
        record.groupId=await this.chrome.tabs.group({tabIds:[agent.id,chat.id]});
        this.manager.designActiveGroupIds.add(record.groupId);
      }else await this.chrome.tabs.group({groupId:agent.groupId,tabIds:[chat.id]});
      const currentAgent=await this.chrome.tabs.get(agent.id);
      await this.chrome.tabs.move(chat.id,{index:currentAgent.index+1});
      const left=await this.chrome.tabs.get(agent.id);
      const right=await this.chrome.tabs.get(chat.id);
      if(left.windowId!==right.windowId||left.groupId!==right.groupId||
         right.index!==left.index+1)throw Error('Chrome could not place Tabs adjacent');
      await this.chrome.tabGroups.update(record.groupId,{collapsed:false});
      record.splitViewId=await this.chrome.tabs.createSplit([agent.id,chat.id]);
      record.state='active';
      await this.save();
      await this.chrome.tabs.update(chat.id,{active:true});
      await this.chrome.windows.update(agent.windowId,{focused:true});
      return {active:true,binding_id:key,tab1_id:agent.id,tab2_id:chat.id,
        ...(sessionId?{sessionId}:{}),splitViewId:record.splitViewId};
    }catch(error){
      try{await this.disable(key)}
      catch(recovery){throw Error(error.message+'; restore failed: '+recovery.message)}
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
    if (record.createdGroup) {
      await this.chrome.tabs.ungroup([record.agentTabId]).catch(()=>{});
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
    return {active:false,binding_id:sessionId,tab1_id:record.agentTabId,
      tab2_id:record.chatTabId,restored:true};
  }

  async closeSession(sessionId) {
    await this.ready;
    return this.serialize(()=>this.disable(sessionId));
  }

  async reconcileState() {
    const daemon=await this.control.status();
    if (!daemon.connected) return;
    const live=new Set(daemon.sessions.map(s=>s.session_id));
    for (const [id,record] of [...this.records]) {
      if (record.sessionId && !live.has(record.sessionId))
        await this.disable(id).catch(()=>{});
    }
    const tabs=await this.chrome.tabs.query({});
    const byId=new Map(tabs.map(tab=>[tab.id,tab]));
    // Chrome may unsplit a pair outside WebHelm. Restore its original layout
    // and stop renewing that Session rather than showing a stale Exit button.
    for (const [id, record] of [...this.records]) {
      const agent=byId.get(record.agentTabId), chat=byId.get(record.chatTabId);
      const together=agent && chat && validId(agent.splitViewId) &&
        agent.splitViewId!==-1 && agent.splitViewId===chat.splitViewId;
      if ((!record.sessionId || live.has(record.sessionId)) && record.state==='active' && !together)
        await this.disable(id).catch(()=>{});
      else if ((!record.sessionId || live.has(record.sessionId)) && together && record.state==='preparing') {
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
        tab.splitViewId===agent.splitViewId &&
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
