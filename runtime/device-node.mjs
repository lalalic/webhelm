// Device Node is an installation prerequisite, never downloaded or
// copied into a new release. Legacy bundles are accepted for rollback.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
const probe=`import {DatabaseSync} from 'node:sqlite';import vm from 'node:vm';
const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE probe (id INTEGER)');db.close();
if(vm.runInNewContext('6*7')!==42)throw Error('Node VM unavailable');
process.stdout.write(JSON.stringify({platform:process.platform,arch:process.arch}));`;
export function deviceNode({home=os.homedir(),preferred=process.execPath,env=process.env}={}){
 const managed=path.join(home,'.local/share/webhelm')+path.sep;
 const locations=[...(env.PATH||'').split(path.delimiter).filter(p=>path.isAbsolute(p)).map(p=>path.join(p,process.platform==='win32'?'node.exe':'node')),'/opt/homebrew/bin/node','/usr/local/bin/node','/usr/bin/node',preferred];
 // Preserve a stable package-manager symlink when it resolves to the
 // chosen Node. Revalidate it on each launch rather than pinning Cellar.
 let preferredReal;try{preferredReal=fs.realpathSync(preferred);}catch{}
 locations.sort((a,b)=>{
  const same=x=>{try{return fs.realpathSync(x)===preferredReal;}catch{return false;}};
  return Number(same(b))-Number(same(a));
 });
 for(const entry of new Set(locations)){
  try{
   if(!path.isAbsolute(entry))continue;
   const node=fs.realpathSync(entry);
   if((process.platform==='win32'?node.toLowerCase().startsWith(managed.toLowerCase()):node.startsWith(managed))||!fs.statSync(node).isFile())continue;
   const result=JSON.parse(execFileSync(node,['--input-type=module','-e',probe],{encoding:'utf8',timeout:5000,stdio:['ignore','pipe','ignore']}));
   if(result.platform===process.platform&&result.arch===process.arch)return entry;
  }catch{}
 }
 throw Error('Install a device Node.js with working node:sqlite and VM support, then retry WebHelm setup');
}
export function releaseNode(root,options){
 const bundled=path.join(root,'bin/node');
 const meta=JSON.parse(fs.readFileSync(path.join(root,'bundle-manifest.json'),'utf8'));
 if(meta.node_mode==='device')return deviceNode(options);
 if(!fs.existsSync(bundled))throw Error('Legacy rollback Node missing');
 return bundled;
}
