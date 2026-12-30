// The daemon polls this short-lived mailbox through the existing CDP Extension
// RPC. Never expose a local HTTP service or execute shell commands in Chrome.
const KEY = 'webhelm.control.v1';
const FRESH_MS = 8_000;
const EXPIRY_MS = 20_000;
const ABANDONED_MS = 10 * 60_000;

const WORKFLOW_ACTIONS=['workflows-list','workflows-start','workflows-approve','workflows-handoff-done','workflows-reopen','workflows-chat','workflows-remove'];
const validKey=key=>typeof key==='string'&&key.length<2048&&/^[A-Za-z0-9+/=]+$/.test(key)?key:undefined;
const RUN_ID=/^[a-z][a-z0-9-]{0,47}-\d{8}-[a-f0-9]{6}$/;
// A run started from Advance: an installed workflow's name, an optional run
// name and text inputs named as in the workflow definition.
function validStart(start){
  if(!start||typeof start!=='object'||!/^[a-z][a-z0-9-]{0,47}$/.test(start.slug||''))return false;
  if(start.title!==undefined&&(typeof start.title!=='string'||start.title.length>120))return false;
  const inputs=start.inputs??{};
  if(typeof inputs!=='object'||Array.isArray(inputs)||Object.keys(inputs).length>32)return false;
  return Object.entries(inputs).every(([k,v])=>/^[a-z][a-z0-9_]{0,47}$/.test(k)&&typeof v==='string'&&v.length<=2000);
}

// Vault requests come only from a user-owned Advance tab. A saved value is
// sealed in the page to the daemon's in-memory key (vault-seal.mjs), so this
// mailbox never holds it in plain text, and status() never returns it.
const VAULT_ACTIONS=['vault-list','vault-save','vault-delete'];
const VAULT_NAME=/^[a-z0-9][a-z0-9._-]{0,63}$/;
function validVault(action,vault){
  if(action==='vault-list')return vault===undefined;
  if(!vault||typeof vault!=='object'||!VAULT_NAME.test(vault.name||''))return false;
  if(action==='vault-delete')return Object.keys(vault).length===1;
  const {name,sites,subdomains,kind,title,sealed,...rest}=vault;
  const b64=v=>typeof v==='string'&&v.length>0&&v.length<16384&&/^[A-Za-z0-9+/=]+$/.test(v);
  return !Object.keys(rest).length&&Array.isArray(sites)&&sites.length<=20&&sites.every(v=>typeof v==='string'&&v.length<=300)&&typeof subdomains==='boolean'
    &&['secret','text'].includes(kind)&&(title===undefined||typeof title==='string'&&title.length<=200)
    &&(sealed===undefined||sealed?.v===1&&Object.keys(sealed).length===4&&b64(sealed.key)&&b64(sealed.iv)&&b64(sealed.data));
}
const withoutSecret=request=>request?.vault?.sealed?{...request,vault:{...request.vault,sealed:'[sealed]'}}:request;

export class ControlChannel {
  constructor(chromeApi, now = () => Date.now(), makeId = () => crypto.randomUUID()) {
    this.chrome = chromeApi;
    this.now = now;
    this.makeId = makeId;
    this.queue = Promise.resolve();
  }

  serialize(fn) {
    const task = this.queue.then(fn);
    this.queue = task.catch(() => {});
    return task;
  }

  async read() {
    return (await this.chrome.storage.session.get(KEY))[KEY] || {};
  }

  async save(state) {
    await this.chrome.storage.session.set({[KEY]: state});
  }

  normalize(state) {
    const result = {...state};
    if (result.request) {
      const age = this.now() - result.request.createdAt;
      if (result.request.state === 'pending' && age > EXPIRY_MS) {
        result.lastResult = {id: result.request.id, ok: false, error: 'The request expired. Try again.'};
        result.request = null;
      } else if (result.request.state === 'processing' && age > ABANDONED_MS) {
        result.lastResult = {id: result.request.id, ok: false,
          error: 'The daemon did not confirm completion. Check current sessions before retrying.'};
        result.request = null;
      }
    }
    return result;
  }

  async status() {
    const state = this.normalize(await this.read());
    const connected = Number.isFinite(state.daemon?.seenAt) &&
      this.now() - state.daemon.seenAt < FRESH_MS;
    return {
      connected,
      profile: connected ? state.daemon.profile || 'default' : 'default',
      sessionCount: connected ? state.daemon.sessions?.length ?? 0 : null,
      sessions: connected ? state.daemon.sessions || [] : [],
      request: withoutSecret(state.request) || null,
      lastResult: state.lastResult || null,
      queue: state.queue || [],
      vaultKey: connected ? state.daemon.vaultKey || null : null,
    };
  }

  async requestStop(action, sessionId, workspace) {
    return this.serialize(async () => {
      if (!['stop-all', 'stop', 'stop-workspace'].includes(action)) throw new Error('Unsupported action');
      const state = this.normalize(await this.read());
      if (state.request) throw new Error('Another WebHelm operation is already running');
      if (!Number.isFinite(state.daemon?.seenAt) || this.now() - state.daemon.seenAt >= FRESH_MS)
        throw new Error('WebHelm daemon is not responding');
      const sessions = state.daemon.sessions || [];
      if (action === 'stop-all' && !sessions.length) throw new Error('No active sessions to stop');
      if (action === 'stop' && !sessions.some(s => s.session_id === sessionId))
        throw new Error('Session is no longer active');
      if (action === 'stop-workspace' && (!workspace || !sessions.some(s => s.workspace === workspace)))
        throw new Error('No active sessions in this workspace');
      const request = {id: this.makeId(), action, ...(action === 'stop' ? {sessionId} : {}),
        ...(action === 'stop-workspace' ? {workspace} : {}),
        state: 'pending', createdAt: this.now()};
      await this.save({...state, request, lastResult: null});
      return {id: request.id, state: 'pending'};
    });
  }

  // Toolbar Design Mode quick start: either the focused chat Tab stays as
  // the companion (url null) or the daemon reopens the focused page (url).
  async requestDesign(design) {
    return this.serialize(async()=>{
      const {provider,companionTabId,url}=design||{};
      if(!['chatgpt','claude','gemini'].includes(provider))throw Error('Invalid Design Mode chat');
      const byTab=Number.isSafeInteger(companionTabId)&&companionTabId>0&&url===null;
      let page=null;
      try{page=typeof url==='string'&&url.length<=4096?new URL(url):null}catch{}
      const byUrl=companionTabId===null&&page&&/^https?:$/.test(page.protocol)&&page.hostname;
      if(!byTab&&!byUrl)throw Error('Invalid Design Mode request');
      const state=this.normalize(await this.read());
      if(state.request)throw Error('Another WebHelm operation is already running');
      if(!Number.isFinite(state.daemon?.seenAt)||this.now()-state.daemon.seenAt>=FRESH_MS)throw Error('WebHelm daemon is not responding');
      const request={id:this.makeId(),action:'design-start',design:{provider,companionTabId,url:byUrl?page.href:null},state:'pending',createdAt:this.now()};
      await this.save({...state,request,lastResult:null});
      return {id:request.id,state:'pending'};
    });
  }

  async requestProfileDelete(expectedProfile,newName) {
    return this.serialize(async()=>{
      const state=this.normalize(await this.read());
      if(state.request)throw Error('Another WebHelm operation is already running');
      if(!Number.isFinite(state.daemon?.seenAt)||this.now()-state.daemon.seenAt>=FRESH_MS)throw Error('WebHelm daemon is not responding');
      if(expectedProfile!==state.daemon.profile)throw Error('Profile identity changed');
      if(!/^[a-z][a-z0-9-]{0,19}$/.test(state.daemon.profile||'')||state.daemon.profile==='default')throw Error('Default Profile cannot be deleted');
      if(state.daemon.sessions?.length||state.queue?.length)throw Error('Finish active Sessions and Queue work before '+(newName===undefined?'deleting':'renaming')+' this Profile');
      if(newName!==undefined&&(!/^[a-z][a-z0-9-]{0,19}$/.test(newName)||newName==='default'||newName===expectedProfile))throw Error('Invalid Profile rename');
      const request={id:this.makeId(),action:newName===undefined?'profile-delete':'profile-rename',...(newName===undefined?{}:{newName}),state:'pending',createdAt:this.now()};
      await this.save({...state,request,lastResult:null});
      return {id:request.id,state:'pending'};
    });
  }

  async requestProfile(action,name,newName) {
    return this.serialize(async()=>{
      if(!['profiles-list','profiles-create','profiles-delete','profiles-rename'].includes(action))throw Error('Invalid Profile action');
      if(action!=='profiles-list'&&(!/^[a-z][a-z0-9-]{0,19}$/.test(name||'')||name==='default'))throw Error('Invalid named Profile');
      const state=this.normalize(await this.read());
      if(state.request)throw Error('Another WebHelm operation is already running');
      if(!Number.isFinite(state.daemon?.seenAt)||this.now()-state.daemon.seenAt>=FRESH_MS)throw Error('WebHelm daemon is not responding');
      if(action==='profiles-rename'&&(!/^[a-z][a-z0-9-]{0,19}$/.test(newName||'')||newName==='default'||newName===name))throw Error('Invalid Profile rename');
      const request={id:this.makeId(),action,name,...(action==='profiles-rename'?{newName}:{}),state:'pending',createdAt:this.now()};
      await this.save({...state,request,lastResult:null});
      return {id:request.id,state:'pending'};
    });
  }

  // Workflow requests come only from a user-owned Advance tab or the side
  // panel; the daemon records them as the user's own start, approval or
  // completed hand-off.
  // workflows-chat opens a Design Mode pair for a run (a new Session and a
  // new ChatGPT, Claude or Gemini chat); workflows-remove deletes a run.
  async requestWorkflow(action,runId,stepId,note,start,provider) {
    return this.serialize(async()=>{
      if(!WORKFLOW_ACTIONS.includes(action))throw Error('Invalid Workflow action');
      if(action==='workflows-start'&&!validStart(start))throw Error('Invalid Workflow start');
      const runOnly=['workflows-chat','workflows-remove'].includes(action);
      if(!['workflows-list','workflows-start'].includes(action)&&(!RUN_ID.test(runId||'')||(runOnly?stepId!==undefined:!/^[a-z][a-z0-9-]{0,47}$/.test(stepId||''))))throw Error('Invalid Workflow step');
      if(action==='workflows-chat'&&!['chatgpt','claude','gemini'].includes(provider))throw Error('Invalid Design Mode chat');
      if(note!==undefined&&(typeof note!=='string'||note.length>2000))throw Error('Invalid Workflow note');
      const state=this.normalize(await this.read());
      if(state.request)throw Error('Another WebHelm operation is already running');
      if(!Number.isFinite(state.daemon?.seenAt)||this.now()-state.daemon.seenAt>=FRESH_MS)throw Error('WebHelm daemon is not responding');
      const request={id:this.makeId(),action,...(['workflows-list','workflows-start'].includes(action)?{}:runOnly?{runId}:{runId,stepId}),
        ...(action==='workflows-chat'?{provider}:{}),
        ...(action==='workflows-start'?{start:{slug:start.slug,...(start.title?{title:start.title}:{}),inputs:{...(start.inputs||{})}}}:{}),
        ...(note?{note}:{}),state:'pending',createdAt:this.now()};
      await this.save({...state,request,lastResult:null});
      return {id:request.id,state:'pending'};
    });
  }

  async requestVault(action,vault) {
    return this.serialize(async()=>{
      if(!VAULT_ACTIONS.includes(action)||!validVault(action,vault))throw Error('Invalid Vault request');
      const state=this.normalize(await this.read());
      if(state.request)throw Error('Another WebHelm operation is already running');
      if(!Number.isFinite(state.daemon?.seenAt)||this.now()-state.daemon.seenAt>=FRESH_MS)throw Error('WebHelm daemon is not responding');
      const request={id:this.makeId(),action,...(vault?{vault}:{}),state:'pending',createdAt:this.now()};
      await this.save({...state,request,lastResult:null});
      return {id:request.id,state:'pending'};
    });
  }

  async requestQueueCancel(queueId) {
    return this.serialize(async () => {
      if (typeof queueId !== 'string' || !queueId) throw new Error('Queue item is required');
      const state = this.normalize(await this.read());
      // The popup can lag the daemon. A vanished item is always a no-op.
      if (!(state.queue || []).some(item => item.id === queueId))
        return {ok:true,skipped:true};
      if (state.request) throw new Error('Another WebHelm operation is already running');
      if (!Number.isFinite(state.daemon?.seenAt) || this.now() - state.daemon.seenAt >= FRESH_MS)
        throw new Error('WebHelm daemon is not responding');
      const request = {id:this.makeId(), action:'queue-cancel', queueId, state:'pending', createdAt:this.now()};
      await this.save({...state, request, lastResult:null});
      return {id:request.id,state:'pending'};
    });
  }

  async requestCommerce(action,cents,slug,version,registry,platform,healagent) {
    return this.serialize(async()=>{
      if(!['credits-status','credits-topup','credits-refresh','actions-catalog','pack-install','pack-remove','stats-status','setup-status','setup-improve-enable','setup-improve-disable','setup-healagent'].includes(action))throw Error('Invalid commerce request');
      if(['pack-install','pack-remove'].includes(action)&&(!['Official','Public','Local'].includes(registry)||typeof slug!=='string'||!(registry!=='Public'?/^[a-z0-9][a-z0-9-]*$/:/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/).test(slug)||(action==='pack-install'&&(typeof version!=='string'||!(registry==="Local"?/^local$/:registry==="Official"?/^[a-f0-9]{40}$/:/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/).test(version)))))throw Error('Invalid pack identifier');
      if(platform!==undefined&&(!['Official','Public','Local'].includes(registry)||typeof platform!=='string'||!/^[a-z0-9][a-z0-9-]*$/.test(platform)))throw Error('Invalid platform');
      if(registry==='Local'&&(action!=='pack-remove'||!platform||slug!==platform))throw Error('Invalid local platform');
      if(action==='setup-healagent'&&healagent!==null){
        const validString=v=>typeof v==='string'&&v.length<=8192&&!v.includes('\0');
        const legacy=Array.isArray(healagent)&&healagent.length>0&&healagent.length<=64&&healagent.every(v=>validString(v)&&v.length>0);
        const template=healagent&&typeof healagent==='object'&&!Array.isArray(healagent)&&Object.keys(healagent).every(k=>['template','instructions','system_prompt','user_prompt'].includes(k))&&validString(healagent.template)&&healagent.template.includes('{system_prompt}')&&healagent.template.includes('{user_prompt}')&&[healagent.instructions??'',healagent.system_prompt??'',healagent.user_prompt??''].every(v=>typeof v==='string'&&v.length<=16386&&!v.includes('\0'));
        if(!legacy&&!template)throw Error('Invalid HealAgent command');
      }
      if(action==='credits-topup'&&![100,500,1000,2000].includes(cents))throw Error('Invalid topup amount');
      const state=this.normalize(await this.read());
      if(state.request)throw Error('Another WebHelm operation is already running');
      if(!Number.isFinite(state.daemon?.seenAt)||this.now()-state.daemon.seenAt>=FRESH_MS)throw Error('WebHelm daemon is not responding');
      const request={id:this.makeId(),action,...(action==='setup-healagent'?{healagent}:{}),...(action==='credits-topup'?{cents}:{}),...(['pack-install','pack-remove'].includes(action)?{slug,version,registry,...(platform?{platform}:{})}:{}),state:'pending',createdAt:this.now()};
      await this.save({...state,request,lastResult:null});
      return {id:request.id,state:'pending'};
    });
  }

  async heartbeat(sessions, queue = [], profile = "default", vaultKey) {
    return this.serialize(async()=>{
      if (!Array.isArray(sessions)) throw new Error('Invalid sessions');
      const state=this.normalize(await this.read());
      await this.save({...state,daemon:{seenAt:this.now(),sessions,profile,vaultKey:validKey(vaultKey)??state.daemon?.vaultKey},queue});
      return {updated:true};
    });
  }

  async poll(sessions, queue = [], profile = "default", vaultKey) {
    return this.serialize(async () => {
      if (!Array.isArray(sessions) || sessions.some(s =>
        typeof s?.session_id !== 'string' || typeof s?.workspace !== 'string'))
        throw new Error('Invalid daemon session listing');
      const state = this.normalize(await this.read());
      const request = state.request?.state === 'pending'
        ? {...state.request, state: 'processing'}
        : state.request || null;
      await this.save({...state, request, daemon: {seenAt: this.now(), sessions,profile,vaultKey:validKey(vaultKey)??state.daemon?.vaultKey}, queue});
      return request?.state === 'processing' && state.request?.state === 'pending'
        ? {id: request.id, action: request.action, ...(request.action.startsWith("profiles-")?{name:request.name}:{}), ...(request.action.startsWith("workflows-")&&request.runId?{runId:request.runId,...(request.stepId?{stepId:request.stepId}:{}),...(request.provider?{provider:request.provider}:{}),...(request.note?{note:request.note}:{})}:{}),...(request.action==="workflows-start"?{start:request.start}:{}), ...(request.newName?{newName:request.newName}:{}), ...(request.sessionId ? {sessionId:request.sessionId} : {}),
          ...(request.workspace ? {workspace:request.workspace} : {}), ...(request.queueId ? {queueId:request.queueId} : {}), ...(request.action==="setup-healagent"?{healagent:request.healagent}:{}),...(request.action==="design-start"?{design:request.design}:{}),...(request.action.startsWith("vault-")&&request.vault?{vault:request.vault}:{}),...(request.action==="credits-topup"?{cents:request.cents}:{}),...(["pack-install","pack-remove"].includes(request.action)?{slug:request.slug,version:request.version,registry:request.registry,...(request.platform?{platform:request.platform}:{})}:{})}
        : null;
    });
  }

  async complete(id, response) {
    return this.serialize(async () => {
      const state = this.normalize(await this.read());
      if (!state.request || state.request.id !== id) return {ignored: true};
      const stoppedCount = response?.stopped_count ?? (response?.stopped ? 1 : 0);
      const errors = response?.errors || [];
      const errorText = response?.error || errors.map(e => e.error || String(e)).join('; ');
      const lastResult = response?.ok
        ? {id, ok: errors.length === 0, stoppedCount, errors, ...(response.deleting ? {deleting:true} : {}), ...(response.queue_id ? {queue_id:response.queue_id,state:response.state} : {}), ...(errors.length ? {error: errorText} : {}), ...((state.request.action.startsWith("profiles-")||state.request.action.startsWith("workflows-")||state.request.action.startsWith("credits-")||state.request.action.startsWith("vault-")||["actions-catalog","pack-install","pack-remove","stats-status","setup-status","setup-improve-enable","setup-improve-disable","setup-healagent","design-start"].includes(state.request.action))?{data:response.data}:{})}
        : {id, ok: false, stoppedCount, errors, error: String(errorText || 'Unable to complete WebHelm action')};
      await this.save({...state, request: null, lastResult});
      return lastResult;
    });
  }
}
