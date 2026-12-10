import {normalizeActionReceipt} from './action-sdk/action-receipt.mjs';
import {validateOutputSchema,validateOutput} from './action-output.mjs';
import fs from 'node:fs';
import {executeActionModule} from './action-worker/action-module.mjs';
import path from 'node:path';
import {BUNDLE_FILE,bundleMetadata,loadRegisteredModule} from './official-bundle.mjs';
import { parse as parseYaml } from 'yaml';
import { ACTIONS_DIR } from './actions-repo.mjs';
import { defaultRoot,officialPlatformSelection,OFFICIAL_SLUG } from './registry-packs.mjs';
import {linkedOfficialBundle} from './official-dev-link.mjs';
import { publicPackSources,defaultPublicRoot } from './public-packs.mjs';


export const PLATFORMS = path.resolve(process.env.WEBHELM_PLATFORM_DIR || path.join(ACTIONS_DIR,'platforms'));

function namePart(name) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/i.test(name)) {
    throw new Error(`invalid platform or action name: ${name}`);
  }
  return name;
}

const platformDescription=m=>typeof m?.description==='string'?m.description.trim().slice(0,240):'';
const dirs=base=>fs.existsSync(base)?fs.readdirSync(base,{withFileTypes:true}).filter(i=>i.isDirectory()&&/^[a-z0-9][a-z0-9-]*$/i.test(i.name)).map(i=>i.name).sort():[];
// Local removal is explicit and destructive. Never follow a platform symlink,
// delete a parent folder, or change any downloaded pack or Git history.
export function localPlatformCatalog(root=PLATFORMS){
 return dirs(root).filter(platform=>fs.existsSync(path.join(root,platform,'manifest.yaml'))).map(platform=>({
   slug:platform,title:platform,registry:'Local',version:'local',installedVersion:'local',
   platforms:[platform],tags:[],description:'Local Actions checkout'
 }));
}
export function removeLocalPlatform(platform,root=PLATFORMS){
 namePart(platform);
 const base=fs.realpathSync(root),target=path.join(base,platform);
 if(!fs.existsSync(target))return {platform,removed:false};
 if(!fs.lstatSync(target).isDirectory()||fs.realpathSync(target)!==target||
    !fs.lstatSync(path.join(target,'manifest.yaml')).isFile())
   throw Error('Not a regular local platform directory');
 fs.rmSync(target,{recursive:true});
 return {platform,removed:true};
}
export function platformSources(root=PLATFORMS,registry=(root===PLATFORMS&&(!process.env.WEBHELM_PLATFORM_DIR||process.env.WEBHELM_PACKS_HOME))?defaultRoot():null){
  const map=new Map();
  function add(base,kind,pack,selection=null){
    for(const platform of dirs(base)){
      if(selection!==null&&!selection.has(platform))continue;
      const dir=path.join(base,platform);
      if(!fs.existsSync(path.join(dir,'manifest.yaml')))continue;
      const source={kind,pack,dir:fs.realpathSync(dir)};
      if(!map.has(platform))map.set(platform,[]);
      map.get(platform).push(source);
    }
  }
  if(registry)for(const pack of dirs(registry)){
    const dir=(pack===OFFICIAL_SLUG?linkedOfficialBundle(registry):null)??path.join(registry,pack,'current'),selection=pack===OFFICIAL_SLUG?officialPlatformSelection(registry):null;
    const metadata=pack===OFFICIAL_SLUG?bundleMetadata(dir):null;
    if(!metadata){add(path.join(dir,'platforms'),'Official',pack,selection);continue;}
    for(const [platform,manifest] of Object.entries(metadata.manifests)){
      if(selection!==null&&!selection.has(platform))continue;
      const source={kind:'Official',pack,dir:fs.realpathSync(dir),bundle:true,bundleVersion:metadata.version,bundleSha256:metadata.sha256,manifest,queues:metadata.queues[platform]};
      if(!map.has(platform))map.set(platform,[]);
      map.get(platform).push(source);
    }
  }
  if(registry)for(const pack of publicPackSources(registry===defaultRoot()?defaultPublicRoot():registry+'-public'))add(path.join(pack.dir,'platforms'),'Public',pack.slug,new Set(pack.enabledPlatforms));
  add(root,'Local',null);
  return map;
}
export function platformEntries(root=PLATFORMS){
  return new Map([...platformSources(root)].map(([name,sources])=>[name,sources.at(-1).dir]));
}
export function platformDirectory(platform){
  const dir=platformEntries().get(namePart(platform));
  if(!dir)throw Error(`unknown platform: ${platform}`);
  return dir;
}
export function listPlatforms(){return [...platformSources().keys()].sort()}
function readManifest(platform,source){
  const m=source.bundle?source.manifest:parseYaml(fs.readFileSync(path.join(source.dir,'manifest.yaml'),'utf8'),{uniqueKeys:true});
  if(!m||typeof m!=='object'||m.platform!==platform)throw Error(`invalid platform manifest: ${platform}`);
  return m;
}
const canonical=name=>namePart(name.replaceAll('_','-'));
function overlay(platform,sources){
  if(!sources?.length)throw Error(`unknown platform: ${platform}`);
  const manifest=Object.create(null), actions=new Map();
  for(const source of sources){
    const m=readManifest(platform,source);
    // Deterministic metadata: local wins, otherwise first official source.
    for(const [key,value] of Object.entries(m))if(key!=='actions'&&!(key==='keep_alive'&&source.kind==='Public')&&(source.kind==='Local'||!Object.hasOwn(manifest,key)))manifest[key]=value;
    const seen=new Set();
    for(const [name,entry] of Object.entries(m.actions??{})){
      const key=canonical(name);
      if(seen.has(key))throw Error(`duplicate action alias: ${platform}/${key}`);
      seen.add(key);
      const record={...source,manifest:m,entry,name:key};
      if(!actions.has(key))actions.set(key,[]);
      actions.get(key).push(record);
    }
  }
  manifest.actions=Object.create(null);
  for(const [name,records] of actions){
    const selected=records.find(r=>r.kind==='Local')??(records.length===1?records[0]:null);
    if(selected)manifest.actions[name]=selected.entry;
  }
  return {manifest,actions};
}
export function platformManifest(platform){return overlay(platform,platformSources().get(namePart(platform))).manifest}
export function platformHeartbeatManifest(platform){
  const trusted=(platformSources().get(namePart(platform))??[]).filter(s=>s.kind!=="Public");
  return trusted.length?overlay(platform,trusted).manifest:{platform};
}
export function resolveAction(platform,action,{root=PLATFORMS,registry}={}){
  const name=canonical(action),sources=platformSources(root,registry).get(namePart(platform));
  return resolveOverlayAction(platform,name,overlay(platform,sources));
}
function resolveOverlayAction(platform,name,o){
  const records=o.actions.get(name)??[],local=records.find(r=>r.kind==='Local'),official=records.filter(r=>r.kind!=='Local');
  if(!local&&official.length>1)throw Error(`conflicting downloaded action: ${platform}/${name} (${official.map(r=>r.kind+':'+r.pack).join(', ')})`);
  const selected=local??official[0];
  if(!selected)throw Error(`unknown action: ${platform}/${name}`);
  const {path:relative,credits}=actionDefinition(selected.manifest,name);
  const file=path.resolve(selected.dir,selected.bundle?BUNDLE_FILE:relative);
  if(!file.startsWith(selected.dir+path.sep)||!fs.existsSync(file))throw Error(`Node action missing or outside platform: ${platform}/${name}`);
  const real=fs.realpathSync(file);
  if(!real.startsWith(selected.dir+path.sep))throw Error(`Node action outside platform: ${platform}/${name}`);
  return {...selected,file:real,credits:selected.bundle?credits:0,source:local?(official.length?'Override':'Local'):selected.kind,packs:official.map(r=>r.pack),profile:{...o.manifest,...selected.manifest}};
}
// Resolve policy files using the same local-first semantics, independently of action files.
export function platformQueueFiles(root=PLATFORMS){
  const output=[];
  for(const [platform,sources] of platformSources(root)){
    const groups=new Map();
    for(const source of sources){
      if(source.kind==='Public')continue;
      if(source.bundle){
        for(const queue of source.queues){
          if(!groups.has(queue))groups.set(queue,[]);
          groups.get(queue).push({...source,platform,queue,file:path.join(source.dir,BUNDLE_FILE)});
        }
        continue;
      }
      const dir=path.join(source.dir,'queues');
      if(!fs.existsSync(dir))continue;
      for(const e of fs.readdirSync(dir,{withFileTypes:true})){
        if(!e.isFile()||!/^[-a-z0-9]+\.mjs$/.test(e.name))continue;
        const queue=e.name.slice(0,-4);
        if(!groups.has(queue))groups.set(queue,[]);
        groups.get(queue).push({...source,platform,queue,file:path.join(dir,e.name)});
      }
    }
    for(const records of groups.values()){
      const selected=records.find(r=>r.kind==='Local')??(records.length===1?records[0]:null);
      if(selected)output.push(selected);
    }
  }
  return output;
}

// Optional declarative scope, not a permission grant. Reject invalid shapes
// before handing them to any provider, including legacy stdin adapters.
export function actionResponsibility(value){
  if(value===undefined)return undefined;
  const keys=['objective','instructions','constraints'];
  if(!value||typeof value!=='object'||Array.isArray(value)||
    Object.keys(value).some(k=>!keys.includes(k))||
    typeof value.objective!=='string'||!value.objective.trim())
    throw Error('Invalid Action responsibility: expected objective and optional instructions/constraints');
  for(const k of keys)if(Object.hasOwn(value,k)&&
    (typeof value[k]!=='string'||!value[k].trim()||value[k].length>8192||value[k].includes('\0')))
    throw Error('Invalid Action responsibility '+k);
  return Object.fromEntries(keys.filter(k=>Object.hasOwn(value,k)).map(k=>[k,value[k]]));
}

export function contractFor(manifest,action){
  const name=canonical(action);
  const entry=Object.entries(manifest.actions??{}).find(([key])=>canonical(key)===name)?.[1];
  const meta=entry&&typeof entry==='object'?entry:{};
  const ownFields=Object.hasOwn(meta,'fields'),ownMedia=Object.hasOwn(meta,'media');
  const responsibility=actionResponsibility(meta.responsibility);
  for(const key of ['fields','media'])if(Object.hasOwn(meta,key)&&(!meta[key]||typeof meta[key]!=='object'||Array.isArray(meta[key])))throw Error(`invalid Action ${key}: ${manifest.platform}/${name}`);
  return {name,title:typeof meta.title==='string'?meta.title:name,
    description:typeof meta.description==='string'?meta.description:'',
    fields:ownFields?meta.fields: name==='post'?(manifest.fields??{}):undefined,
    media:ownMedia?meta.media: name==='post'?manifest.media:undefined,
    ...(typeof meta.notes==='string'?{notes:meta.notes}:{}),
    ...(typeof meta.context==='string'?{context:meta.context}:{}),
    ...(responsibility!==undefined?{responsibility}:{}),
    ...(meta.output!==undefined?{output:meta.output}:{})};
}
export function actionProfile(platform,action){
  const selected=resolveAction(platform,action);
  return {platform,...contractFor(selected.manifest,selected.name),credits:selected.credits,source:selected.source};
}
export function platformProfile(platform,action){
  if(action!==undefined)return actionProfile(platform,action);
  return profileFromOverlay(platform,overlay(platform,platformSources().get(namePart(platform))));
}
function profileFromOverlay(platform,o){
  const manifest=o.manifest;
  const keys = ['platform', 'display_name', 'description', 'aliases', 'implementation_status', 'media', 'fields', 'capabilities', 'content_mapping', 'keep_alive', 'notes'];
  const result=Object.fromEntries(keys.filter(k => k in manifest).map(k => [k, manifest[k]]));
  result.actions=Object.keys(manifest.actions).map(name=>{
    try{const a=resolveOverlayAction(platform,name,o);return {platform,...contractFor(a.manifest,a.name),credits:a.credits,source:a.source}}catch(error){return {name,blocked:true,error:error.message}}
  });
  const post=result.actions.find(a=>a.name==='post'&&!a.blocked);
  if(post){
    if(post.fields!==undefined)result.fields=post.fields;
    else delete result.fields;
    if(post.media!==undefined)result.media=post.media;
    else delete result.media;
  }
  return result;
}

// One installed-source snapshot, preserving normal local/Official precedence.
// Bad individual manifests remain explicitly blocked, not a usable profile.
export function allPlatformProfiles(){
  const sources=platformSources();
  return [...sources.keys()].sort().map(platform=>{
    try{return profileFromOverlay(platform,overlay(platform,sources.get(platform)))}
    catch(error){return {platform,blocked:true,error:error.message}}
  });
}

export function actionDefinition(manifest, action) {
  const name = namePart(action.replaceAll('_', '-'));
  const entry = manifest.actions?.[action] ?? manifest.actions?.[name] ?? Object.entries(manifest.actions??{}).find(([key])=>canonical(key)===name)?.[1];
  const relative = typeof entry === 'string' ? entry : entry?.path;
  const credits = typeof entry === 'string' ? 0 : (entry?.credits ?? 0);
  if (typeof relative !== 'string' || !/^actions\/[\w-]+\.mjs$/.test(relative))
    throw Error(`unknown or non-Node platform action ${manifest.platform}/${name}`);
  if (!Number.isSafeInteger(credits) || credits < 0 || credits > 100000)
    throw Error(`invalid credits for ${manifest.platform}/${name}`);
  return {path:relative,credits};
}
export function listActionCatalog(){
  const items=[],errors=[];
  const tags=value=>Array.isArray(value)?value.filter(t=>typeof t==="string"&&t.trim()).map(t=>t.trim().slice(0,80)):[];
  for(const [platform,sources] of platformSources()){
    try{
      const o=overlay(platform,sources);
      for(const name of o.actions.keys()){
        try{
          const a=resolveOverlayAction(platform,name,o),meta=typeof a.entry==="object"&&a.entry?a.entry:{},contract=contractFor(a.manifest,name);
          items.push({platform,platformName:typeof o.manifest.display_name==="string"?o.manifest.display_name:platform,name,
            ...contract,
            platformDescription:platformDescription(a.manifest),platformTags:tags(o.manifest.tags).slice(0,3),tags:[...new Set(tags(meta.tags).length?tags(meta.tags):tags(a.manifest.tags))].slice(0,3),credits:a.credits,source:a.source,packs:a.packs});
        }catch(e){
          errors.push({platform,action:name,error:e.message});
          items.push({platform,platformName:o.manifest.display_name||platform,name,title:name,description:e.message,platformTags:tags(o.manifest.tags).slice(0,3),tags:tags(o.manifest.tags).slice(0,3),credits:null,source:"Conflict",blocked:true});
        }
      }
    }catch(e){errors.push({platform,error:e.message})}
  }
  return {items,errors};
}
export function resolveAutomaticAction(platform,action,options){
  const resolved=resolveAction(platform,action,options);
  if(resolved.kind==="Public")throw Error("Public npm Actions require explicit execution");
  return resolved;
}
export function actionCredits(platform,action){return resolveAction(platform,action).credits}
export function actionPath(platform,action){return resolveAction(platform,action).file}

export function validateConfig(platform, action, config, profile) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('platform config must be a JSON object');
  const { fields = {}, media = {} } = contractFor(profile??resolveAction(platform,action).manifest,action);
  for (const [name, spec] of Object.entries(fields)) {
    if (!spec || typeof spec !== 'object' || spec.type === 'operation' || spec.implemented===false) continue;
    const value = config[name];
    if (spec.required && (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length))) {
      throw new Error(`${platform}: missing required field ${name}`);
    }
    if (value === undefined || value === null) continue;
    if (spec.type === 'string') {
      const text = String(value);
      const max = spec.max_chars ?? spec.max_chars_including_tags;
      if (spec.min_chars !== undefined && text && text.length < spec.min_chars) throw new Error(`${name} too short`);
      if (max !== undefined && text.length > max) throw new Error(`${name} too long`);
    } else if (spec.type === 'string_list') {
      const values = Array.isArray(value) ? value : String(value).split(',').map(v => v.trim()).filter(Boolean);
      if (spec.max_count !== undefined && values.length > spec.max_count) throw new Error(`${name} has too many items`);
      if (spec.max_chars_each !== undefined && values.some(v => String(v).length > spec.max_chars_each)) throw new Error(`${name} item too long`);
      if (spec.max_total_chars !== undefined && values.reduce((n,v) => n + String(v).length,0) > spec.max_total_chars) throw new Error(`${name} total length exceeds limit`);
    } else if (spec.type === 'boolean' && spec.strict===true && typeof value !== 'boolean') {
      throw new Error(`${name} must be a boolean`);
    } else if (spec.type === 'integer') {
      const n=Number(value);if(!Number.isSafeInteger(n)||spec.minimum!==undefined&&n<spec.minimum||spec.maximum!==undefined&&n>spec.maximum)throw Error(`${name} must be an integer in the documented range`);
    } else if (spec.type === 'enum' && !(spec.values || []).includes(value)) {
      throw new Error(`${name} must be one of: ${(spec.values || []).join(', ')}`);
    }
  }
  const maxImages = media.images?.max_count;
  if (maxImages !== undefined && (config.images || []).length > maxImages) throw new Error('images exceeds platform maximum');
}

export async function invokePlatformAction(platform, action, { helpers, config, log, resolved=resolveAction(platform,action) }) {
  validateConfig(platform,action,config,resolved.manifest);
  const {output}=contractFor(resolved.manifest,action);
  if(output!==undefined)validateOutputSchema(output);
  let value=await executeActionModule({file:resolved.file,bundle:resolved.bundle,platform,action,helpers,config,log});
  if(output!==undefined){value=normalizeActionReceipt(value);validateOutput(output,value);}
  return value;
}

/** Find the queue whose policy dispatches an Action. Never infer registration from
 *  a manifest key; the daemon watches the same queues/ directory. */
export async function queueForAction(platform, action) {
  let match=null;
  for(const {file,queue,bundle} of platformQueueFiles().filter(x=>x.platform===platform)){
    const stat=fs.statSync(file);
    const module=await loadRegisteredModule(file,platform,queue,{bundle,queue:true,revision:`${stat.mtimeMs}-${stat.size}`});
    if (module.default?.action && canonical(module.default.action) === canonical(action)) {
      resolveAutomaticAction(platform,module.default.action);
      resolveAutomaticAction(platform,module.default.validate);
      if (match) throw Error(`multiple queues registered for ${platform}/${action}; enqueue by queue name`);
      match=queue;
    }
  }
  return match;
}
