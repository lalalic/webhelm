// Content-verified Rust candidate installation. This never changes
// the legacy current Runtime pointer, Chrome profile, or daemon socket.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {ensurePrivateWindowsDir,verifyPrivateWindowsPath} from './windows-security.mjs';
import {createReadStream} from 'node:fs';

const manifestName='release-integrity.json';
const required=[
 'bin/webhelm.mjs','package.json','bundle-manifest.json','runtime/service-worker/bridge.mjs',
 'runtime/action-worker/session-process.mjs','runtime/extension/manifest.json','node_modules/yaml/package.json'];
const hash=value=>createHash('sha256').update(value).digest('hex');
async function fileHash(file){
 const h=createHash('sha256');for await(const chunk of createReadStream(file))h.update(chunk);return h.digest('hex');
}
async function inventory(root,relative=''){
 const out=[];
 const names=(await fs.readdir(path.join(root,relative))).sort();
 for(const name of names){
  const rel=relative?relative+'/'+name:name;
  if(rel===manifestName)continue;
  const file=path.join(root,rel),st=await fs.lstat(file);
  if(st.isDirectory())out.push(...await inventory(root,rel));
  else if(st.isFile())out.push({path:rel,bytes:st.size,executable:process.platform==='win32'?rel.toLowerCase().endsWith('.exe'):Boolean(st.mode&0o111),sha256:await fileHash(file)});
  else throw Error('Unsupported release entry (symlinks forbidden): '+rel);
 }
 return out;
}
async function metadata(root){
 const pkg=JSON.parse(await fs.readFile(path.join(root,'package.json'),'utf8'));
 const bundle=JSON.parse(await fs.readFile(path.join(root,'bundle-manifest.json'),'utf8'));
 const extension=JSON.parse(await fs.readFile(path.join(root,'runtime/extension/manifest.json'),'utf8'));
 if(pkg.name!=='webhelm'||pkg.version!==extension.version||bundle.implementation!=='rust-development')
  throw Error('Runtime/Extension version or implementation mismatch');
 if(!/^\d+\.\d+\.\d+$/.test(pkg.version)||(bundle.node_mode==='device'?bundle.node!=='device':bundle.node_mode!==undefined||!/^v22\.\d+\.\d+$/.test(bundle.node)))
  throw Error('Invalid release version');
 if(bundle.platform!==process.platform||bundle.arch!==process.arch)throw Error('Release platform or architecture mismatch');
 return {version:pkg.version,platform:bundle.platform,arch:bundle.arch,node:bundle.node,...(bundle.node_mode?{node_mode:bundle.node_mode}:{}),implementation:bundle.implementation};
}
function checkInventory(meta,files){
 const legacy=meta.node_mode!=='device';
 const win=meta.platform==='win32';
 if(win&&legacy)throw Error('Windows requires device Node');
 if(!legacy&&files.some(f=>['bin/node','bin/node.exe','NODE-LICENSE'].includes(f.path)))throw Error('Device Node release must not bundle Node');
 const executables=win?['bin/webhelm-rust-dev.exe','bin/webhelm-cli.exe']:['bin/webhelm-rust-dev','bin/webhelm','bin/webhelm-dev-daemon',...(legacy?['bin/node']:['bin/webhelm-cli'])];
 for(const rel of [...required,...executables])if(!files.some(f=>f.path===rel))throw Error('Incomplete release: '+rel);
 for(const rel of executables)if(!files.find(f=>f.path===rel)?.executable)throw Error('Missing executable: '+rel);

}
export async function sealRelease(root){
 root=await fs.realpath(root);
 const meta=await metadata(root);
 const files=await inventory(root);
 checkInventory(meta,files);
 const contents={schema:1,...meta,files};
 const bytes=JSON.stringify(contents)+'\n';
 await fs.writeFile(path.join(root,manifestName),bytes,{flag:'wx',mode:0o600});
 return {sha256:hash(bytes),...meta,files:files.length};
}
export async function verifyRelease(root,expected){
 if(!/^[a-f0-9]{64}$/.test(expected||''))throw Error('Expected trusted release manifest SHA-256 required');
 const st=await fs.lstat(root);
 if(!st.isDirectory()||st.isSymbolicLink())throw Error('Release root must be a real directory');
 const manifest=path.join(root,manifestName);
 const m=await fs.lstat(manifest);
 if(!m.isFile()||m.size>8_000_000)throw Error('Invalid release manifest');
 const bytes=await fs.readFile(manifest);
 if(hash(bytes)!==expected)throw Error('Release manifest digest mismatch');
 const v=JSON.parse(bytes);
 const meta=await metadata(root);
 if(v.schema!==1||Object.entries(meta).some(([k,val])=>v[k]!==val))throw Error('Release metadata mismatch');
 const actual=await inventory(root);
 if(JSON.stringify(actual)!==JSON.stringify(v.files))throw Error('Release content integrity mismatch');
 checkInventory(meta,actual);
 return {sha256:expected,...meta,files:actual.length};
}
async function privateDir(dir){
 const st=await fs.lstat(dir);
 if(process.platform==='win32'){verifyPrivateWindowsPath(dir,true);return;}
 if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o077)!==0)throw Error('Expected private owned release store: '+dir);
}
export async function stageRelease(source,expected,store){
 const receipt=await verifyRelease(source,expected);
 if(process.platform==='win32'){ensurePrivateWindowsDir(path.dirname(store));ensurePrivateWindowsDir(store);}
 else await fs.mkdir(store,{recursive:true,mode:0o700});
 await privateDir(store);
 store=await fs.realpath(store);
 const dest=path.join(store,receipt.version+'-'+receipt.arch+'-'+expected.slice(0,24));
 let exists=false;
 try{await fs.lstat(dest);exists=true;}catch(e){if(e.code!=='ENOENT')throw e;}
 if(exists){
  const existing=await verifyRelease(dest,expected);
  return {...existing,path:dest,staged:false};
 }
 const temp=await fs.mkdtemp(path.join(store,'.stage-'));
 const payload=path.join(temp,'payload');
 try{
  await fs.cp(source,payload,{recursive:true,force:false,errorOnExist:true,verbatimSymlinks:true});
  await verifyRelease(payload,expected);
  try{await fs.rename(payload,dest);}
  catch(e){
   if(!['EEXIST','ENOTEMPTY'].includes(e.code))throw e;
   await verifyRelease(dest,expected);
  }
  return {...receipt,path:dest,staged:true};
 }finally{await fs.rm(temp,{recursive:true,force:true});}
}
