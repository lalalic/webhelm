import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { ACTIONS_DIR } from './actions-repo.mjs';
import { defaultRoot } from './registry-packs.mjs';


export const PLATFORMS = path.resolve(process.env.WEBHELM_PLATFORM_DIR || path.join(ACTIONS_DIR,'platforms'));

function namePart(name) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/i.test(name)) {
    throw new Error(`invalid platform or action name: ${name}`);
  }
  return name;
}

export function platformEntries(root=PLATFORMS) {
  const entries=new Map();
  const dirs=(base)=>fs.existsSync(base)?fs.readdirSync(base,{withFileTypes:true}).filter(i=>i.isDirectory()&&/^[a-z0-9][a-z0-9-]*$/i.test(i.name)).map(i=>i.name).sort():[];
  for(const name of dirs(root)) {
    const dir=path.join(root,name);
    if(fs.existsSync(path.join(dir,'manifest.yaml')))entries.set(name,dir);
  }
  if(root!==PLATFORMS || process.env.WEBHELM_PLATFORM_DIR)return entries;
  const registry=defaultRoot(), duplicate=new Set();
  for(const pack of dirs(registry)){
    const base=path.join(registry,pack,'current','platforms');
    for(const name of dirs(base)){
      const dir=path.join(base,name);
      if(!fs.existsSync(path.join(dir,'manifest.yaml')) || fs.existsSync(path.join(root,name,'manifest.yaml')))continue;
      if(entries.has(name)){entries.delete(name);duplicate.add(name)}
      else if(!duplicate.has(name))entries.set(name,dir);
    }
  }
  return entries;
}
export function platformDirectory(platform) {
  const dir=platformEntries().get(namePart(platform));
  if(!dir)throw Error(`unknown or conflicting platform: ${platform}`);
  return dir;
}
export function listPlatforms() {return [...platformEntries().keys()].sort()}
export function platformManifest(platform) {
  const file = path.join(platformDirectory(platform), 'manifest.yaml');
  if (!fs.existsSync(file)) throw new Error(`unknown platform: ${platform}`);
  const manifest = parseYaml(fs.readFileSync(file, 'utf8'), { uniqueKeys: true });
  if (!manifest || typeof manifest !== 'object' || manifest.platform !== platform) {
    throw new Error(`invalid platform manifest: ${platform}`);
  }
  return manifest;
}

export function platformProfile(platform) {
  const manifest = platformManifest(platform);
  const fields = ['platform', 'display_name', 'aliases', 'implementation_status', 'media', 'fields', 'capabilities', 'content_mapping', 'keep_alive', 'notes'];
  return Object.fromEntries(fields.filter(k => k in manifest).map(k => [k, manifest[k]]));
}

export function actionDefinition(manifest, action) {
  const name = namePart(action.replaceAll('_', '-'));
  const entry = manifest.actions?.[action] ?? manifest.actions?.[name];
  const relative = typeof entry === 'string' ? entry : entry?.path;
  const credits = typeof entry === 'string' ? 0 : (entry?.credits ?? 0);
  if (typeof relative !== 'string' || !/^actions\/[\w-]+\.mjs$/.test(relative))
    throw Error(`unknown or non-Node platform action ${manifest.platform}/${name}`);
  if (!Number.isSafeInteger(credits) || credits < 0 || credits > 100000)
    throw Error(`invalid credits for ${manifest.platform}/${name}`);
  return {path:relative,credits};
}
export function listActionCatalog() {
  const items=[],errors=[];
  const tags=value=>Array.isArray(value)?value.filter(t=>typeof t==="string"&&t.trim()).map(t=>t.trim().slice(0,80)):[];
  for(const platform of listPlatforms()){
    try{
      const m=platformManifest(platform);
      for(const [name,entry] of Object.entries(m.actions??{})){
        try{
          const {credits}=actionDefinition(m,name);
          const meta=typeof entry==="object"&&entry?entry:{};
          items.push({platform,platformName:typeof m.display_name==="string"?m.display_name:platform,name,
            title:typeof meta.title==="string"?meta.title:name,description:typeof meta.description==="string"?meta.description:"",
            tags:[...new Set([...tags(m.tags),...tags(meta.tags)])].sort(),credits});
        }catch(e){errors.push({platform,action:name,error:e.message})}
      }
    }catch(e){errors.push({platform,error:e.message})}
  }
  return {items,errors};
}
export function actionCredits(platform,action) {
  return actionDefinition(platformManifest(platform),action).credits;
}
export function actionPath(platform, action) {
  const name = namePart(action.replaceAll('_', '-'));
  const {path:relative}=actionDefinition(platformManifest(platform),action);
  const directory = platformDirectory(platform);
  const file = path.resolve(directory, relative);
  if (!file.startsWith(path.resolve(directory) + path.sep) || !fs.existsSync(file)) {
    throw new Error(`Node action missing or outside platform: ${platform}/${name}`);
  }
  return file;
}

export function validateConfig(platform, action, config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('platform config must be a JSON object');
  if (action !== 'post') return;
  const { fields = {}, media = {} } = platformProfile(platform);
  for (const [name, spec] of Object.entries(fields)) {
    if (typeof spec !== 'object' || spec?.type === 'operation') continue;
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
    } else if (spec.type === 'enum' && !(spec.values || []).includes(value)) {
      throw new Error(`${name} must be one of: ${(spec.values || []).join(', ')}`);
    }
  }
  const maxImages = media.images?.max_count;
  if (maxImages !== undefined && (config.images || []).length > maxImages) throw new Error('images exceeds platform maximum');
}

export async function invokePlatformAction(platform, action, { helpers, config, log }) {
  const file = actionPath(platform, action);
  validateConfig(platform, action, config);
  const module = await import(pathToFileURL(file).href + `?mtime=${fs.statSync(file).mtimeMs}`);
  const runner = module.run || module.default;
  if (typeof runner !== 'function') throw new Error(`Node action does not export a run function: ${platform}/${action}`);
  return runner({ helpers, config, log });
}

/** Find the queue whose policy dispatches an Action. Never infer registration from
 *  a manifest key; the daemon watches the same queues/ directory. */
export async function queueForAction(platform, action) {
  const dir=path.join(platformDirectory(platform),'queues');
  if (!fs.existsSync(dir)) return null;
  let match=null;
  for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
    if (!entry.isFile() || !/^[a-z0-9-]+\.mjs$/.test(entry.name)) continue;
    const file=path.join(dir,entry.name);
    const stat=fs.statSync(file);
    const module=await import(pathToFileURL(file).href+`?version=${stat.mtimeMs}-${stat.size}`);
    if (module.default?.action === action) {
      if (match) throw Error(`multiple queues registered for ${platform}/${action}; enqueue by queue name`);
      match=entry.name.slice(0,-4);
    }
  }
  return match;
}
