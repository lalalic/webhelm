// Official Actions are a public GitHub repository, not a hosted registry.
// Git authenticates the immutable commit and every object in its tree.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {parse as parseYaml} from 'yaml';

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
function validateId(slug,version){if(slug!==OFFICIAL_SLUG||!SHA.test(version||''))throw Error('Expected webhelm-actions and a full Git commit SHA')}
function installed(root){
 try{
  const base=path.join(root,OFFICIAL_SLUG),dir=fs.realpathSync(path.join(base,'current'));
  const version=path.basename(dir);
  if(!SHA.test(version)||dir!==path.join(fs.realpathSync(path.join(base,'versions')),version))return null;
  return version;
 }catch{return null}
}
export function installedOfficialVersion(root=defaultRoot()){return installed(path.resolve(root))}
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
 const base='https://api.github.com/repos/lalalic/webhelm-actions';
 const commit=await getJson(base+'/commits/main',options),version=commit.sha,tree=commit.commit?.tree?.sha;
 if(!SHA.test(version||'')||!SHA.test(tree||''))throw Error('Invalid GitHub commit');
 const entries=await getJson(base+'/git/trees/'+tree+'?recursive=1',options);
 if(entries.sha!==tree||entries.truncated||!Array.isArray(entries.tree))throw Error('Invalid GitHub tree');
 const platforms=[...new Set(entries.tree.filter(x=>x.type==='blob'&&x.mode==='100644').map(x=>x.path?.match(/^platforms\/([a-z0-9][a-z0-9-]*)\/manifest\.yaml$/)?.[1]).filter(Boolean))].sort();
 if(!platforms.length)throw Error('Official repo contains no platforms');
 const installedVersion=installed(rootFor(options));
 return {packs:[{slug:OFFICIAL_SLUG,version,installedVersion,update:!!installedVersion&&version!==installedVersion,platforms,title:'WebHelm Official Actions',description:'Official platform Actions from GitHub',tags:[]}],errors:[]};
}
// Download only the selected public commit, without checkout filters,
// executing scripts, importing code, or writing into local custom Actions.
export async function installRegistryPack(slug,version,options={}){
 validateId(slug,version);
 const root=rootFor(options),base=path.join(root,slug),versions=path.join(base,'versions'),target=path.join(versions,version);
 if(installed(root)===version)return {slug,version,alreadyInstalled:true};
 fs.mkdirSync(versions,{recursive:true,mode:0o700});
 const tmp=fs.mkdtempSync(path.join(versions,'.incoming-'));
 try{
  const repo=path.join(tmp,'git'),output=path.join(tmp,'files');
  fs.mkdirSync(repo);fs.mkdirSync(output);
  await git(['init','--bare','--quiet'],repo);
  if(options.fetchCommit)await options.fetchCommit(repo,version);
  else await git(['fetch','--no-tags','--depth=1',OFFICIAL_REPO,version],repo);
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
  options.beforeActivate?.();
  fs.renameSync(output,target);current(root,version);
  return {slug,version,path:target,platforms:count};
 }finally{fs.rmSync(tmp,{recursive:true,force:true})}
}
// Install the whole official repository at one resolved, immutable revision.
export async function installAllOfficialActions(options={}){
 const {packs}=await listRegistryCatalog(options);
 const pack=packs.find(p=>p.slug===OFFICIAL_SLUG);
 if(!pack)throw Error('Official Actions repository is unavailable');
 const result=await installMarketplacePack(pack.slug,pack.version,options);
 return {...result,platforms:pack.platforms.length};
}
export async function installMarketplacePack(slug,version,options={}){
 validateId(slug,version);
 if(installed(rootFor(options))===version)return {slug,version,alreadyInstalled:true};
 if(fs.existsSync(path.join(rootFor(options),slug,'versions',version)))return rollbackRegistryPack(slug,version,options);
 return installRegistryPack(slug,version,options);
}
export async function rollbackRegistryPack(slug,version,options={}){
 validateId(slug,version);
 const root=rootFor(options);
 // Verify against an independent clean download, then compare the local tree.
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'wh-rollback-'));
 try{
  const verified=await installRegistryPack(slug,version,{root:temp,fetchCommit:options.fetchCommit});
  const target=path.join(root,slug,'versions',version);
  const walk=(base,rel='')=>fs.readdirSync(path.join(base,rel),{withFileTypes:true}).flatMap(d=>{
   const file=path.join(rel,d.name);
   if(d.isDirectory())return walk(base,file);
   if(!d.isFile())throw Error('Invalid local pack entry');
   return [file];
  }).sort();
  const files=walk(verified.path);
  if(JSON.stringify(files)!==JSON.stringify(walk(target))||files.some(f=>!fs.readFileSync(path.join(verified.path,f)).equals(fs.readFileSync(path.join(target,f)))))throw Error('Official local version differs from GitHub');
  options.beforeActivate?.();
  current(root,version);return {slug,version,path:target};
 }finally{fs.rmSync(temp,{recursive:true,force:true})}
}
