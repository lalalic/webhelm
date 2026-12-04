import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {parse as parseYaml} from 'yaml';
import {defaultRoot} from './registry-packs.mjs';
export const PUBLIC_KEYWORD='webhelm-actions';
const ORIGIN='https://registry.npmjs.org';
const NAME=/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const VERSION=/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;
const SLUG=/^[a-z0-9][a-z0-9-]*$/;
const MAX=10_000_000;
export const defaultPublicRoot=()=>defaultRoot()+'-public';
const key=name=>createHash('sha256').update(name).digest('hex');
const compare=(a,b)=>{const x=a.split('-')[0].split('.').map(Number),y=b.split('-')[0].split('.').map(Number);for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]-y[i];return a===b?0:a.includes('-')&&!b.includes('-')?-1:!a.includes('-')&&b.includes('-')?1:a.localeCompare(b)};
async function get(url,options={},limit=524288){
 const u=new URL(url);
 if(u.origin!==ORIGIN||u.username||u.password)throw Error('Untrusted npm registry URL');
 const r=await (options.fetch||fetch)(u.href,{redirect:'error',credentials:'omit',signal:options.signal||AbortSignal.timeout(18000)});
 if(!r.ok)throw Error('npm registry request failed: '+r.status);
 if(Number(r.headers.get('content-length'))>limit)throw Error('npm response too large');
 const reader=r.body.getReader(),chunks=[];let size=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>limit)throw Error('npm response too large');chunks.push(value)}}finally{await reader.cancel().catch(()=>{})}
 return Buffer.concat(chunks,size);
}
function metadata(m,name,version){
 if(!m||m.name!==name||m.version!==version||!NAME.test(name)||!VERSION.test(version)||!Array.isArray(m.keywords)||!m.keywords.includes(PUBLIC_KEYWORD))throw Error('Missing WebHelm npm keyword or invalid package identity');
 const platforms=m.webhelm?.platforms;
 if(!Array.isArray(platforms)||!platforms.length||platforms.length>50||platforms.some(p=>typeof p!=='string'||!SLUG.test(p))||new Set(platforms).size!==platforms.length)throw Error('Invalid webhelm.platforms declaration');
 const tags=Array.isArray(m.webhelm.tags)?m.webhelm.tags.filter(t=>typeof t==='string'&&t.length<=80):[];
 // No npm lifecycle scripts or dependency installation. Packages must be self-contained.
 if(Object.keys(m.dependencies||{}).length||Object.keys(m.optionalDependencies||{}).length||Object.keys(m.peerDependencies||{}).length||m.bundleDependencies||m.bundledDependencies)throw Error('Public Action Pack must be self-contained');
 return {slug:name,version,platforms,tags,title:typeof m.webhelm.title==='string'?m.webhelm.title:name,description:typeof m.description==='string'?m.description:'',registry:'Public'};
}
function publicSelection(root,name){
 const file=path.join(root,key(name),'enabled-platforms.json');
 if(!fs.existsSync(file))return null;
 const values=JSON.parse(fs.readFileSync(file,'utf8'));
 if(!Array.isArray(values)||values.some(v=>typeof v!=='string'||!SLUG.test(v)))throw Error('Invalid public platform selection');
 return new Set(values);
}
function setPublicSelection(root,name,selection){
 const base=path.join(root,key(name));fs.mkdirSync(base,{recursive:true,mode:0o700});
 const file=path.join(base,'enabled-platforms.json');
 if(selection===null){fs.rmSync(file,{force:true});return}
 const tmp=file+'.'+randomUUID()+'.tmp';
 try{fs.writeFileSync(tmp,JSON.stringify([...selection].sort()),{mode:0o600,flag:'wx'});fs.renameSync(tmp,file)}
 finally{fs.rmSync(tmp,{force:true})}
}
export function publicPackSources(root=defaultPublicRoot()){
 const out=[];
 if(!fs.existsSync(root))return out;
 for(const d of fs.readdirSync(root,{withFileTypes:true})){
  if(!d.isDirectory()||!/^[a-f0-9]{64}$/.test(d.name))continue;
  try{
   const dir=fs.realpathSync(path.join(root,d.name,'current')),base=fs.realpathSync(path.join(root,d.name,'versions'));
   if(!dir.startsWith(base+path.sep))continue;
   const m=JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8')),p=metadata(m,m.name,m.version);
   if(key(m.name)===d.name){const selection=publicSelection(root,m.name);out.push({...p,dir,enabledPlatforms:p.platforms.filter(platform=>selection===null||selection.has(platform))})}
  }catch{}
 }
 return out;
}
export function removePublicPack(name,{root=defaultPublicRoot(),platform}={}){
 if(!NAME.test(name))throw Error('Invalid npm package identity');
 if(platform!==undefined&&!SLUG.test(platform))throw Error('Invalid public platform');
 const pack=publicPackSources(root).find(p=>p.slug===name);
 if(!pack)return {slug:name,removed:false};
 if(platform!==undefined){
  const enabled=new Set(pack.enabledPlatforms),removed=enabled.delete(platform);
  if(removed)setPublicSelection(root,name,enabled);
  return {slug:name,platform,version:pack.version,removed};
 }
 const link=path.join(root,key(name),'current');
 if(!fs.lstatSync(link).isSymbolicLink())throw Error('Invalid public pack link');
 fs.unlinkSync(link);setPublicSelection(root,name,null);
 return {slug:name,version:pack.version,removed:true};
}
export function installedPublicCatalog(root=defaultPublicRoot()){
 return publicPackSources(root).map(({dir,...p})=>({...p,installedVersion:p.version,update:false}));
}
function sameFiles(a,b){
 const files=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(d=>{
  if(d.isDirectory())return files(path.join(dir,d.name)).map(x=>path.join(d.name,x));
  if(!d.isFile())throw Error('Unsafe cached public pack entry');
  return [d.name];
 }).sort();
 const aa=files(a),bb=files(b);
 return JSON.stringify(aa)===JSON.stringify(bb)&&aa.every(f=>fs.readFileSync(path.join(a,f)).equals(fs.readFileSync(path.join(b,f))));
}
export async function listPublicCatalog(options={}){
 const installed=new Map(publicPackSources(options.root).map(p=>[p.slug,p]));
 const opts={...options,signal:options.signal||AbortSignal.timeout(18000)};
 const results=JSON.parse(await get(ORIGIN+'/-/v1/search?text=keywords%3A'+PUBLIC_KEYWORD+'&size=100',opts));
 if(!Array.isArray(results.objects))throw Error('Invalid npm search results');
 const packs=[],errors=[];let cursor=0;
 const names=[...new Set(results.objects.map(o=>o.package?.name).filter(n=>typeof n==='string'&&NAME.test(n)))];
 await Promise.all(Array.from({length:Math.min(6,names.length)},async()=>{while(cursor<names.length){
  const name=names[cursor++];
  try{
   const m=JSON.parse(await get(ORIGIN+'/'+encodeURIComponent(name)+'/latest',opts));
   const p=metadata(m,name,m.version);const active=installed.get(name);p.installedVersion=active?.version||null;p.enabledPlatforms=active?.enabledPlatforms||[];p.update=!!p.installedVersion&&compare(p.version,p.installedVersion)>0;p.platforms=[...new Set([...p.platforms,...(active?.platforms||[])])].sort();packs.push(p);
  }catch(e){errors.push({pack:name,error:e.message})}
 }}));
 return {packs:packs.sort((a,b)=>a.slug.localeCompare(b.slug)),errors};
}
// npm tarballs use ustar entries. Extract only regular files under package/;
// reject links, traversal, special entries and archive extensions.
function extract(archive,target){
 const tar=gunzipSync(archive,{maxOutputLength:30_000_000});let pos=0,count=0;const seen=new Set();
 const field=(h,a,b)=>h.subarray(a,b).toString('utf8').split('\0')[0];
 while(pos+512<=tar.length){
  const h=tar.subarray(pos,pos+512);pos+=512;if(h.every(b=>b===0)){if(!tar.subarray(pos).every(b=>b===0))throw Error('Invalid tar trailer');return}
  const type=h[156],prefix=field(h,345,500),name=(prefix?prefix+'/':'')+field(h,0,100),sizeText=field(h,124,136).trim();
  if(!/^[0-7]+$/.test(sizeText))throw Error('Invalid tar size');
  const size=parseInt(sizeText,8),rel=name.replace(/^package\//,'');
  if(!name.startsWith('package/')||!rel||!/^[a-zA-Z0-9_./@-]+$/.test(rel)||rel.split('/').some(p=>!p||p==='.'||p==='..')||seen.has(rel)||++count>1000||pos+size>tar.length)throw Error('Unsafe npm archive path');
  if(type!==0&&type!==48)throw Error('Unsupported npm archive entry');
  if(rel==='package.json'||rel.startsWith('platforms/')){
   const file=path.join(target,rel);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,tar.subarray(pos,pos+size),{flag:'wx',mode:0o600});
  }
  seen.add(rel);pos+=Math.ceil(size/512)*512;
 }
 throw Error('Missing tar trailer');
}
export async function installPublicPack(name,version,options={}){
 if(!NAME.test(name)||!VERSION.test(version))throw Error('Invalid npm package identity');
 const root=options.root||defaultPublicRoot(),current=publicPackSources(root).find(p=>p.slug===name);
 const platform=options.platform;
 if(platform!==undefined&&!SLUG.test(platform))throw Error('Invalid public platform');
 if(current?.version===version){
  if(platform!==undefined&&!current.platforms.includes(platform))throw Error('Unknown public platform');
  if(platform!==undefined){const enabled=new Set(current.enabledPlatforms);enabled.add(platform);setPublicSelection(root,name,enabled)}
  else setPublicSelection(root,name,null);
  return {slug:name,version,alreadyInstalled:true,...(platform?{platform}:{})};
 }
 if(current&&compare(version,current.version)<=0)throw Error('Public pack downgrade not supported');
 const m=JSON.parse(await get(ORIGIN+'/'+encodeURIComponent(name)+'/'+encodeURIComponent(version),options)),p=metadata(m,name,version);
 if(typeof m.dist?.integrity!=='string'||!/^sha512-[A-Za-z0-9+/]{86}==$/.test(m.dist.integrity))throw Error('Missing SHA-512 npm integrity');
 if(platform!==undefined&&!p.platforms.includes(platform))throw Error('Unknown public platform');
 const archive=await get(m.dist.tarball,options,MAX);
 if('sha512-'+createHash('sha512').update(archive).digest('base64')!==m.dist.integrity)throw Error('npm archive integrity mismatch');
 const base=path.join(root,key(name)),versions=path.join(base,'versions'),target=path.join(versions,version);
 fs.mkdirSync(versions,{recursive:true,mode:0o700});
 const tmp=fs.mkdtempSync(path.join(versions,'.incoming-'));
 try{
  extract(archive,tmp);
  const local=JSON.parse(fs.readFileSync(path.join(tmp,'package.json'),'utf8')),actual=metadata(local,name,version);
  if(JSON.stringify(actual.platforms)!==JSON.stringify(p.platforms))throw Error('npm platform declaration mismatch');
  const platformRoot=path.join(tmp,'platforms'),names=fs.readdirSync(platformRoot,{withFileTypes:true});
  if(names.some(d=>!d.isDirectory()||!p.platforms.includes(d.name))||names.length!==p.platforms.length)throw Error('Unexpected platform in npm archive');
  for(const platform of p.platforms){
   const dir=path.join(platformRoot,platform),manifest=parseYaml(fs.readFileSync(path.join(dir,'manifest.yaml'),'utf8'),{uniqueKeys:true});
   if(manifest?.platform!==platform||!manifest.actions||typeof manifest.actions!=='object'||Array.isArray(manifest.actions))throw Error('Invalid public action manifest');
   // Public packages may not register automatic browser work.
   if(manifest.keep_alive||fs.existsSync(path.join(dir,'queues')))throw Error('Public packages cannot register automatic queues or heartbeats');
   for(const [action,entry] of Object.entries(manifest.actions)){
    const rel=typeof entry==='string'?entry:entry?.path,credits=typeof entry==='string'?0:entry?.credits??0;
    if(!/^[a-z0-9][a-z0-9_-]*$/i.test(action)||typeof rel!=='string'||!/^actions\/[\w-]+\.mjs$/.test(rel)||!fs.existsSync(path.join(dir,rel))||!Number.isSafeInteger(credits)||credits<0||credits>100000)throw Error('Invalid public action definition');
   }
  }
  if(fs.existsSync(target)){
   if(!sameFiles(tmp,target))throw Error('Cached public pack differs from verified npm download');
  }else fs.renameSync(tmp,target);
  const link=path.join(base,'current.tmp-'+process.pid);fs.rmSync(link,{force:true});fs.symlinkSync(target,link);
  const original=publicSelection(root,name);
  try{
   setPublicSelection(root,name,platform===undefined?null:new Set([...(current?.enabledPlatforms||[]).filter(p=>actual.platforms.includes(p)),platform]));
   fs.renameSync(link,path.join(base,'current'));
  }catch(error){setPublicSelection(root,name,original);fs.rmSync(link,{force:true});throw error}
  return {slug:name,version,path:target};
 }finally{fs.rmSync(tmp,{recursive:true,force:true})}
}
