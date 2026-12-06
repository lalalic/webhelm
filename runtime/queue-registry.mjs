import {watch, existsSync, readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join, resolve} from 'node:path';
import {loadRegisteredModule} from './official-bundle.mjs';
import {PLATFORMS,platformSources,platformQueueFiles,resolveAutomaticAction} from './platforms.mjs';
import {PlatformDeliveryQueue} from './platform-delivery-queue.mjs';

const validName=/^[a-z0-9][a-z0-9-]*$/;
function definitions(root) {
  const files=new Map();
  for(const {platform,dir:site,queue,file,bundle} of platformQueueFiles(root)){
    if(!validName.test(platform)||!validName.test(queue))continue;
    const hash=createHash('sha256').update(file).update(readFileSync(file)).digest('hex');
    files.set(`${platform}/${queue}`,{platform,site,queue,file,bundle,signature:hash});
  }
  return files;
}
function validPolicy(definition, platform, root) {
  if (!definition || typeof definition!=='object') throw TypeError('queue policy must export an object');
  if (typeof definition.group!=='function' || typeof definition.title!=='function') throw TypeError('queue policy needs group(action) and title(action)');
  if (typeof definition.action!=='string' || typeof definition.validate!=='string') throw TypeError('queue policy needs action and validate action names');
  for(const name of [definition.action,definition.validate])resolveAutomaticAction(platform,name,{root});
  for (const name of ['merge','execute','url','success']) {
    if (definition[name]!==undefined && typeof definition[name]!=='function') throw TypeError(`${name} must be a function`);
  }
  if (definition.concurrency!==undefined && (!Number.isInteger(definition.concurrency) || definition.concurrency<1 || definition.concurrency>32)) throw TypeError('concurrency must be 1..32');
  if (definition.intervalMs!==undefined && (!Number.isInteger(definition.intervalMs) || definition.intervalMs<100 || definition.intervalMs>3600000)) throw TypeError('intervalMs must be 100..3600000');
  if (definition.retries!==undefined && (!Number.isInteger(definition.retries) || definition.retries<0 || definition.retries>100)) throw TypeError('retries must be 0..100');
}

export class PlatformQueueRegistry {
  constructor({platformsRoot=PLATFORMS,persistenceRoot,startSession,stopSession,runAction,
    logger=()=>{},pollMs=10000,paused=false,failClosedSends=false}={}) {
    this.platformsRoot=resolve(platformsRoot);
    this.persistenceRoot=persistenceRoot;
    this.startSession=startSession;
    this.stopSession=stopSession;
    this.runAction=runAction;
    this.logger=logger;
    this.pollMs=pollMs;
    this.paused=paused;
    this.failClosedSends=Boolean(failClosedSends);
    this.records=new Map();
    this.watchers=new Map();
    this.refreshing=Promise.resolve();
    this.timer=null;
    this.interval=null;
    this.closed=false;
  }
  async refresh() {
    this.refreshing=this.refreshing.catch(()=>{}).then(()=>this._refresh());
    return this.refreshing;
  }
  async _refresh() {
    if (this.closed) return;
    const found=definitions(this.platformsRoot);
    for (const [key,entry] of found) {
      const existing=this.records.get(key);
      try {
        const module=await loadRegisteredModule(entry.file,entry.platform,entry.queue,{bundle:entry.bundle,queue:true,revision:entry.signature});
        const definition=module.default;
        validPolicy(definition,entry.platform,this.platformsRoot);
        if(existing&&existing.signature===entry.signature){existing.instance.enabled=true;continue;}
        if (existing) {
          existing.instance.setDefinition(definition);
          existing.instance.enabled=true;
          existing.signature=entry.signature;
          continue;
        }
        const instance=new PlatformDeliveryQueue({platform:entry.platform,queue:entry.queue,definition,
          persistenceRoot:this.persistenceRoot,startSession:this.startSession,stopSession:this.stopSession,
          runAction:this.runAction,logger:this.logger,failClosedSends:this.failClosedSends});
        this.records.set(key,{instance,signature:entry.signature});
        if (!this.paused) instance.start();
      } catch(error) {
        if(existing)existing.instance.enabled=false;
        this.logger({event:'queue_policy_load_failed',key,error:String(error)});
      }
    }
    for (const [key,record] of this.records) {
      if (!found.has(key)) record.instance.enabled=false; // Preserve data; do not drop an in-flight worker.
    }
    this._syncWatchers();
  }
  _syncWatchers() {
    const dirs=new Set([this.platformsRoot]);
    for (const {dir} of [...platformSources(this.platformsRoot).values()].flat()) {
      dirs.add(dir);
      if (existsSync(join(dir,'queues'))) dirs.add(join(dir,'queues'));
    }
    for (const [dir,watcher] of this.watchers) if (!dirs.has(dir)) {
      watcher.close();this.watchers.delete(dir);
    }
    for (const dir of dirs) {
      if (this.watchers.has(dir) || !existsSync(dir)) continue;
      try {
        const watcher=watch(dir,()=>this._scheduleRefresh());
        watcher.on('error',error=>this.logger({event:'queue_watch_error',dir,error:String(error)}));
        this.watchers.set(dir,watcher);
      } catch(error) { this.logger({event:'queue_watch_error',dir,error:String(error)}); }
    }
  }
  _scheduleRefresh() {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>this.refresh().catch(error=>this.logger({event:'queue_refresh_error',error:String(error)})),100);
    this.timer.unref?.();
  }
  async start() {
    await this.refresh();
    this.interval=setInterval(()=>this._scheduleRefresh(),this.pollMs);
    this.interval.unref?.();
    return this;
  }
  setPaused(paused) {
    this.paused=Boolean(paused);
    for (const {instance} of this.records.values()) {
      if (this.paused) { instance.started=false;clearTimeout(instance.wakeTimer); }
      else {instance.started=false;instance.start();}
    }
  }
  get(platform,queue) {
    const entry=this.records.get(`${platform}/${queue}`);
    if (!entry || !entry.instance.enabled) throw Error(`queue not registered: ${platform}/${queue}`);
    return entry.instance;
  }
  enqueue({platform,queue,config}) { return this.get(platform,queue).enqueue(config); }
  list() { return {ok:true,items:[...this.records.values()].flatMap(({instance})=>instance.list().items)}; }
  receipt(id) {
    for(const {instance} of this.records.values()){
      const result=instance.receipt(id);
      if(result)return result;
    }
    throw Error('Unknown queue receipt');
  }
  cancel(id) {
    for (const {instance} of this.records.values()) if (instance.has(id)) return instance.cancel(id);
    return {ok:true,queue_id:id,skipped:true};
  }
  activeCount() { return [...this.records.values()].reduce((sum,{instance})=>sum+instance.active.size,0); }
  async stopScheduler() { this.paused=true;await Promise.all([...this.records.values()].map(({instance})=>instance.stopScheduler())); }
  async shutdown() {
    this.closed=true;
    clearTimeout(this.timer);clearInterval(this.interval);
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    await this.refreshing.catch(()=>{});
    await Promise.all([...this.records.values()].map(({instance})=>instance.shutdown()));
  }
}
