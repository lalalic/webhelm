// Official releases contain a signed compiled bundle, not a source checkout.
// The legacy Git importer remains available only with explicit fixture injection.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {parse as parseYaml} from 'yaml';
import {bundleMetadata} from './official-bundle.mjs';
import {downloadOfficialBundle,fetchOfficialManifest,releaseCatalog} from './official-release.mjs';
import {linkedOfficialCheckout,linkedOfficialRevision,linkedOfficialBundle,assertImmutablePack} from './official-dev-link.mjs';

export const OFFICIAL_REPO='https://github.com/lalalic/webhelm-actions.git';
export const OFFICIAL_SLUG='webhelm-actions';
const SHA=/^[a-f0-9]{40}$/;
const SLUG=/^[a-z0-9][a-z0-9-]*$/;
export const defaultRoot=()=>path.resolve(process.env.WEBHELM_PACKS_HOME||path.join(os.homedir(),'.local','webhelm','registry-packs'));
const run=promisify(execFile);
function rootFor(options){return path.resolve(options.root||defaultRoot())}
function gitEnv(){
 const env={...process.env};
 // Public read only: never use user credentials, helpers, config or hooks.
 for(const k of Object.keys(env))if(k.startsWith('GIT_'))delete env[k];
 return {...env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0',GIT_ASKPASS:'/usr/bin/false',GCM_INTERACTIVE:'never'};
}
async function git(args,cwd){
 return (await run('git',['-c','credential.helper=','-c','core.hooksPath=/dev/null','-c','protocol.file.allow=never',...args],{cwd,env:gitEnv(),timeout:45000,maxBuffer:32_000_000,encoding:'buffer'})).stdout;
}
function validateId(slug,version){if(slug!==OFFICIAL_SLUG||!SHA.test(version||''))throw Error('Expected webhelm-actions and a 40-character version (legacy full Git commit SHA)')}
function installed(root){
 const linked=linkedOfficialRevision(root);if(linked)return linked;
 try{
  const base=path.join(root,OFFICIAL_SLUG),dir=fs.realpathSync(path.join(base,'current'));
  const version=path.basename(dir);
  if(!SHA.test(version)||dir!==path.join(fs.realpathSync(path.join(base,'versions')),version))return null;
  return version;
 }catch{return null}
}
export function installedOfficialVersion(root=defaultRoot()){return installed(path.resolve(root))}
function availablePlatforms(root,version=installed(root)){
 if(!version)return [];
 const linked=linkedOfficialCheckout(root);
 const base=linked?(linkedOfficialBundle(root)??linked.checkout):path.join(root,OFFICIAL_SLUG,'versions',version);
 const bundled=bundleMetadata(base);if(bundled)return Object.keys(bundled.manifests).sort();
 const dir=path.join(base,'platforms');
 return fs.readdirSync(dir,{withFileTypes:true}).filter(d=>d.isDirectory()&&SLUG.test(d.name)&&fs.existsSync(path.join(dir,d.name,'manifest.yaml'))).map(d=>d.name).sort();
}
// Missing selection is the legacy all-platforms installation. Explicit
// selection survives updates, including an empty list after the last Remove.
export function officialPlatformSelection(root=defaultRoot()){
 const file=path.join(root,OFFICIAL_SLUG,'enabled-platforms.json');
 if(!fs.existsSync(file))return null;
 const value=JSON.parse(fs.readFileSync(file,'utf8'));
 if(!Array.isArray(value)||value.some(x=>typeof x!=='string'||!SLUG.test(x)))throw Error('Invalid official platform selection');
 return new Set(value);
}
function setSelection(root,selection){
 const base=path.join(root,OFFICIAL_SLUG),file=path.join(base,'enabled-platforms.json');
 fs.mkdirSync(base,{recursive:true,mode:0o700});
 if(selection===null){fs.rmSync(file,{force:true});return}
 const tmp=fs.mkdtempSync(path.join(base,'.selection-'));
 try{fs.writeFileSync(path.join(tmp,'selection'),JSON.stringify([...selection].sort()),{mode:0o600});fs.renameSync(path.join(tmp,'selection'),file)}
 finally{fs.rmSync(tmp,{recursive:true,force:true})}
}
export function enabledOfficialPlatforms(root=defaultRoot()){
 const selection=officialPlatformSelection(root);
 return availablePlatforms(root).filter(p=>selection===null||selection.has(p));
}
export function removeRegistryPack(slug,{root=defaultRoot(),platform}={}){
 if(slug!==OFFICIAL_SLUG)throw Error('Unknown official pack');
 assertImmutablePack(root);
 if(platform!==undefined&&!SLUG.test(platform))throw Error('Invalid official platform');
 const version=installed(root);
 if(!version)return {slug,removed:false};
 const enabled=new Set(enabledOfficialPlatforms(root));
 if(platform!==undefined){
  const removed=enabled.delete(platform);
  if(removed)setSelection(root,enabled);
  return {slug,platform,version,removed};
 }
 const link=path.join(root,slug,'current');
 if(!fs.lstatSync(link).isSymbolicLink())throw Error('Invalid official pack link');
 fs.unlinkSync(link);setSelection(root,new Set());
 return {slug,version,removed:true};
}
export async function installOfficialPlatform(slug,version,platform,options={}){
 validateId(slug,version);
 if(!SLUG.test(platform||''))throw Error('Invalid official platform');
 const root=rootFor(options),currentVersion=installed(root);
 assertImmutablePack(root);
 const enabled=new Set(enabledOfficialPlatforms(root));enabled.add(platform);
 if(currentVersion===version){
  if(!availablePlatforms(root).includes(platform))throw Error('Unknown official platform');
  options.beforeActivate?.();setSelection(root,enabled);
  return {slug,version,platform};
 }
 // Validate the selected platform before activation, not after changing state.
 const original=officialPlatformSelection(root);
 let selected=false;
 try{
  const result=await installMarketplacePack(slug,version,{...options,beforeActivate(platforms){
   if(!platforms.includes(platform))throw Error('Unknown official platform');
   options.beforeActivate?.();setSelection(root,enabled);selected=true;
  }});
  return {...result,platform};
 }catch(e){if(selected)setSelection(root,original);throw e}
}
export function installedRegistryCatalog(root=defaultRoot()){
 const version=installed(root);if(!version)return [];
 return [{slug:OFFICIAL_SLUG,version,installedVersion:version,update:false,development:!!linkedOfficialCheckout(root),platforms:availablePlatforms(root),enabledPlatforms:enabledOfficialPlatforms(root),title:'WebHelm Official Actions',description:'Signed Official Action Pack',tags:[]}];
}

function current(root,version){
 const base=path.join(root,OFFICIAL_SLUG),target=path.join(base,'versions',version);
 const link=path.join(base,'current.tmp-'+process.pid);
 fs.rmSync(link,{force:true});fs.symlinkSync(target,link);fs.renameSync(link,path.join(base,'current'));
}
async function getJson(url,options){
 const r=await (options.fetch||fetch)(url,{headers:{accept:'application/vnd.github+json','user-agent':'webhelm-runtime'},redirect:'error',signal:options.signal||AbortSignal.timeout(15000)});
 if(!r.ok)throw Error('GitHub official registry: HTTP '+r.status);
 if(Number(r.headers.get('content-length'))>2_000_000||!r.body)throw Error('GitHub response too large');
 const reader=r.body.getReader(),chunks=[];let size=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>2_000_000)throw Error('GitHub response too large');chunks.push(value)}}finally{await reader.cancel().catch(()=>{})}
 return JSON.parse(Buffer.concat(chunks,size).toString());
}
export async function listRegistryCatalog(options={}){
 if(!options.fetchCommit){
  const {metadata}=await fetchOfficialManifest(undefined,options);
  const root=rootFor(options),installedVersion=installed(root),development=!!linkedOfficialCheckout(root);
  return {packs:[{slug:OFFICIAL_SLUG,version:metadata.version,installedVersion,update:!development&&!!installedVersion&&metadata.version!==installedVersion,development,platforms:[...new Set([...Object.keys(metadata.manifests),...availablePlatforms(root)])].sort(),enabledPlatforms:enabledOfficialPlatforms(root),platformCatalog:releaseCatalog(metadata),title:'WebHelm Official Actions',description:'Signed Official Action Pack',tags:[]}],errors:[]};
 }
 const base='https://api.github.com/repos/lalalic/webhelm-actions';
 const commit=await getJson(base+'/commits/main',options),version=commit.sha,tree=commit.commit?.tree?.sha;
 if(!SHA.test(version||'')||!SHA.test(tree||''))throw Error('Invalid GitHub commit');
 const entries=await getJson(base+'/git/trees/'+tree+'?recursive=1',options);
 if(entries.sha!==tree||entries.truncated||!Array.isArray(entries.tree))throw Error('Invalid GitHub tree');
 const platforms=[...new Set(entries.tree.filter(x=>x.type==='blob'&&x.mode==='100644').map(x=>x.path?.match(/^platforms\/([a-z0-9][a-z0-9-]*)\/manifest\.yaml$/)?.[1]).filter(Boolean))].sort();
 if(!platforms.length)throw Error('Official repo contains no platforms');
 let platformCatalog={};
 const index=entries.tree.find(x=>x.path==='platforms/_catalog.json'&&x.type==='blob'&&x.mode==='100644');
 if(index){
  if(!SHA.test(index.sha||''))throw Error('Invalid official catalog blob');
  const blob=await getJson(base+'/git/blobs/'+index.sha,options);
  if(blob.sha!==index.sha||blob.encoding!=='base64'||typeof blob.content!=='string')throw Error('Invalid official catalog');
  const bytes=Buffer.from(blob.content,'base64');
  const data=JSON.parse(bytes.toString());
  const validTags=v=>Array.isArray(v)&&v.length<=3&&v.every(t=>typeof t==='string'&&t.length>0&&t.length<=80);
  if(data.schema!==1||!data.platforms||typeof data.platforms!=='object'||Array.isArray(data.platforms))throw Error('Invalid official catalog schema');
  for(const [name,p] of Object.entries(data.platforms)){
   if(!platforms.includes(name)||!validTags(p.tags)||typeof p.title!=='string'||!Array.isArray(p.actions)||p.actions.length>250||p.actions.some(a=>!SLUG.test(a.name)||!validTags(a.tags)||typeof a.title!=='string'||!Number.isSafeInteger(a.credits)||a.credits<0||a.credits>100000))throw Error('Invalid official platform metadata');
   platformCatalog[name]={title:p.title,...(typeof p.description==='string'?{description:p.description.trim().slice(0,240)}:{}),tags:p.tags,actions:p.actions.map(({name,title,tags,credits,description,fields,media,notes})=>{
    if(description!==undefined&&(typeof description!=='string'||description.length>4000))throw Error('Invalid official Action description');
    for(const value of [fields,media])if(value!==undefined&&(!value||typeof value!=='object'||Array.isArray(value)||JSON.stringify(value).length>24000))throw Error('Invalid official Action contract');
    if(notes!==undefined&&(typeof notes!=='string'||notes.length>4000))throw Error('Invalid official Action notes');
    return {name,title,tags,credits,...(description!==undefined?{description}:{}),...(fields!==undefined?{fields}:{}),...(media!==undefined?{media}:{}),...(notes!==undefined?{notes}:{})};
   })};
  }
 }
 const installedVersion=installed(rootFor(options)),development=!!linkedOfficialCheckout(rootFor(options));
 return {packs:[{slug:OFFICIAL_SLUG,version,installedVersion,update:!development&&!!installedVersion&&version!==installedVersion,development,platforms:[...new Set([...platforms,...availablePlatforms(rootFor(options))])].sort(),enabledPlatforms:enabledOfficialPlatforms(rootFor(options)),platformCatalog,title:'WebHelm Official Actions',description:'Signed Official Action Pack',tags:[]}],errors:[]};
}
// Download only the selected public commit, without checkout filters,
// executing scripts, importing code, or writing into local custom Actions.
export async function installRegistryPack(slug,version,options={}){
 validateId(slug,version);
 const root=rootFor(options),base=path.join(root,slug),versions=path.join(base,'versions'),target=path.join(versions,version);
 assertImmutablePack(root);
 if(installed(root)===version)return {slug,version,alreadyInstalled:true};
 fs.mkdirSync(versions,{recursive:true,mode:0o700});
 const tmp=fs.mkdtempSync(path.join(versions,'.incoming-'));
 try{
  if(!options.fetchCommit){
   const output=path.join(tmp,'files');fs.mkdirSync(output);
   const metadata=await downloadOfficialBundle(version,output,options),platforms=Object.keys(metadata.manifests).sort();
   if(fs.existsSync(target))throw Error('Official version already exists; use pack rollback');
   assertImmutablePack(root);options.beforeActivate?.(platforms);
   fs.renameSync(output,target);current(root,version);
   return {slug,version,path:target,platforms:platforms.length};
  }
  const repo=path.join(tmp,'git'),output=path.join(tmp,'files');
  fs.mkdirSync(repo);fs.mkdirSync(output);
  await git(['init','--bare','--quiet'],repo);
  await options.fetchCommit(repo,version);
  const head=(await git(['rev-parse','FETCH_HEAD'],repo)).toString().trim();
  if(head!==version)throw Error('Official commit mismatch');
  await git(['fsck','--strict','--no-reflogs'],repo);
  const lines=(await git(['ls-tree','-r','-z','--full-tree',version,'--','platforms'],repo)).toString().split('\0').filter(Boolean);
  if(!lines.length||lines.length>2000)throw Error('Invalid official tree size');
  let total=0;const seen=new Set();
  for(const line of lines){
   const m=line.match(/^(100644|100755) blob ([a-f0-9]{40})\t(platforms\/[A-Za-z0-9_./-]+)$/);
   if(!m||m[3].split('/').some(x=>!x||x==='.'||x==='..')||seen.has(m[3]))throw Error('Unsafe official tree entry');
   seen.add(m[3]);
   const bytes=await git(['cat-file','blob',m[2]],repo);
   total+=bytes.length;if(total>30_000_000)throw Error('Official pack too large');
   const file=path.join(output,m[3]);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,bytes,{flag:'wx',mode:m[1]==='100755'?0o700:0o600});
  }
  const platforms=path.join(output,'platforms');
  let count=0;
  for(const d of fs.readdirSync(platforms,{withFileTypes:true})){
   if(!d.isDirectory()||!SLUG.test(d.name)||!fs.existsSync(path.join(platforms,d.name,'manifest.yaml')))continue;
   const manifest=parseYaml(fs.readFileSync(path.join(platforms,d.name,'manifest.yaml'),'utf8'),{uniqueKeys:true});
   if(manifest?.platform!==d.name||!manifest.actions||typeof manifest.actions!=='object')throw Error('Invalid official platform manifest');
   count++;
   for(const entry of Object.values(manifest.actions)){
    const file=typeof entry==='string'?entry:entry?.path;
    if(typeof file!=='string'||!/^actions\/[\w-]+\.mjs$/.test(file)||!fs.existsSync(path.join(platforms,d.name,file)))throw Error('Invalid official action file');
   }
  }
  if(!count)throw Error('Official pack contains no platforms');
  fs.writeFileSync(path.join(output,'manifest.json'),JSON.stringify({slug,version,repo:OFFICIAL_REPO}));
  // Re-download rather than trusting an old modified on-disk version.
  if(fs.existsSync(target))throw Error('Official version already exists; use pack rollback or remove the inactive version explicitly');
  assertImmutablePack(root);
  options.beforeActivate?.(fs.readdirSync(platforms,{withFileTypes:true}).filter(d=>d.isDirectory()&&SLUG.test(d.name)&&fs.existsSync(path.join(platforms,d.name,'manifest.yaml'))).map(d=>d.name));
  fs.renameSync(output,target);current(root,version);
  return {slug,version,path:target,platforms:count};
 }finally{fs.rmSync(tmp,{recursive:true,force:true})}
}
// Install the whole official repository at one resolved, immutable revision.
export async function installAllOfficialActions(options={}){
 assertImmutablePack(rootFor(options));
 const {packs}=await listRegistryCatalog(options);
 const pack=packs.find(p=>p.slug===OFFICIAL_SLUG);
 if(!pack)throw Error('Official Actions repository is unavailable');
 const result=await installMarketplacePack(pack.slug,pack.version,options);
 if(!options.preserveSelection)setSelection(rootFor(options),null);
 return {...result,platforms:availablePlatforms(rootFor(options)).length};
}
export async function installMarketplacePack(slug,version,options={}){
 validateId(slug,version);
 assertImmutablePack(rootFor(options));
 if(installed(rootFor(options))===version)return {slug,version,alreadyInstalled:true};
 if(fs.existsSync(path.join(rootFor(options),slug,'versions',version)))return rollbackRegistryPack(slug,version,options);
 return installRegistryPack(slug,version,options);
}
export async function rollbackRegistryPack(slug,version,options={}){
 validateId(slug,version);
 const root=rootFor(options);
 assertImmutablePack(root);
 // Verify against an independent clean download, then compare the local tree.
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'wh-rollback-'));
 try{
  const verified=await installRegistryPack(slug,version,{...options,root:temp,beforeActivate:undefined});
  const target=path.join(root,slug,'versions',version);
  const walk=(base,rel='')=>fs.readdirSync(path.join(base,rel),{withFileTypes:true}).flatMap(d=>{
   const file=path.join(rel,d.name);
   if(d.isDirectory())return walk(base,file);
   if(!d.isFile())throw Error('Invalid local pack entry');
   return [file];
  }).sort();
  const files=walk(verified.path);
  if(JSON.stringify(files)!==JSON.stringify(walk(target))||files.some(f=>!fs.readFileSync(path.join(verified.path,f)).equals(fs.readFileSync(path.join(target,f)))))throw Error('Official local version differs from signed release');
  assertImmutablePack(root);
  options.beforeActivate?.(availablePlatforms(root,version));
  current(root,version);return {slug,version,path:target};
 }finally{fs.rmSync(temp,{recursive:true,force:true})}
}
