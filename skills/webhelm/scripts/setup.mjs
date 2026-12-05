// Standalone Skill bootstrap: only device Node and tar are needed.
// Fetch trusted official GitHub release index and archive; no npm/npx.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createWriteStream} from 'node:fs';
import {Readable,Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';
const exec=promisify(execFile);
const origin='https://github.com/lalalic/webhelm/releases';
const sha=/^[a-f0-9]{64}$/;
export async function bootstrap({home=os.homedir(),fetcher=fetch,run=exec}={}){
 try{const {DatabaseSync}=await import('node:sqlite');new DatabaseSync(':memory:').close();}catch{throw Error('Device Node.js must provide working node:sqlite');}
 const root=path.join(home,'.local/share/webhelm');
 const cfg=path.join(home,'.config/webhelm');
 const stable=path.join(root,'runtime-current/bin/webhelm.mjs');
 // Existing installation never downloads or replaces a running engine.
 if(await fs.lstat(path.join(cfg,'engine-selection.json')).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;})){
  return JSON.parse((await run(process.execPath,[stable,'setup'],{timeout:180000,maxBuffer:2_000_000})).stdout);
 }
 const r=await fetcher(origin+'/latest/download/release-index.json',{signal:AbortSignal.timeout(30000)});
 if(!r.ok)throw Error('No published WebHelm release index; retry after GitHub release publication');
 const index=await r.json();
 if(index.schema!==1||index.node_mode!=='device'||!/^\d+\.\d+\.\d+$/.test(index.version)||!Array.isArray(index.assets))throw Error('No compatible lightweight WebHelm release published');
 const assets=index.assets.filter(a=>a.platform===process.platform&&a.arch===process.arch);
 if(assets.length!==1)throw Error('Unsupported WebHelm platform '+process.platform+'/'+process.arch);
 const a=assets[0],name='webhelm-'+index.version+'-'+process.platform+'-'+process.arch+'.tar.gz';
 if(a.url!==origin+'/download/v'+index.version+'/'+name||!sha.test(a.archive_sha256)||!sha.test(a.manifest_sha256))throw Error('Invalid official release asset');
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),'wh-skill-install-'));
 try{
  const file=path.join(temp,'bundle.tar.gz');
  const response=await fetcher(a.url,{signal:AbortSignal.timeout(180000)});
  if(!response.ok||!response.body)throw Error('Core download failed: '+response.status);
  const hash=createHash('sha256');let size=0;
  await pipeline(Readable.fromWeb(response.body),new Transform({transform(chunk,_enc,cb){
   size+=chunk.length;if(size>32*1024*1024)return cb(Error('Unexpected Core archive size'));
   hash.update(chunk);cb(null,chunk);
  }}),createWriteStream(file,{flags:'wx',mode:0o600}));
  if(hash.digest('hex')!==a.archive_sha256)throw Error('Core archive checksum mismatch');
  const list=(await run('tar',['-tzf',file],{timeout:30000,maxBuffer:2_000_000})).stdout.trim().split('\n');
  if(list.some(p=>!p.startsWith('bundle/')||p.includes('\\')||p.split('/').includes('..')))throw Error('Unsafe archive entry');
  await run('tar',['-xzf',file,'-C',temp,'--no-same-owner'],{timeout:60000});
  const bundle=path.join(temp,'bundle');
  const manifest=await fs.readFile(path.join(bundle,'release-integrity.json'));
  if(createHash('sha256').update(manifest).digest('hex')!==a.manifest_sha256)throw Error('Core manifest checksum mismatch');
  const meta=JSON.parse(manifest);
  if(meta.node_mode!=='device'||meta.version!==index.version||meta.platform!==process.platform||meta.arch!==process.arch)throw Error('Unexpected Core manifest');
  // Archive was verified against the official index before execution.
  // The release CLI independently verifies every file before staging.
  const cli=path.join(bundle,'bin/webhelm.mjs');
  const staged=JSON.parse((await run(process.execPath,[cli,'engine','stage',bundle,a.manifest_sha256],{timeout:60000,maxBuffer:2_000_000})).stdout);
  return JSON.parse((await run(process.execPath,[path.join(staged.path,'bin/webhelm.mjs'),'engine','install',staged.path,a.manifest_sha256,'--confirm'],{timeout:180000,maxBuffer:2_000_000})).stdout);
 }finally{await fs.rm(temp,{recursive:true,force:true});}
}
if(import.meta.url===pathToFileURL(process.argv[1]||'').href){
 try{console.log(JSON.stringify(await bootstrap()));}catch(e){console.error('WebHelm setup: '+e.message);process.exitCode=1;}
}
