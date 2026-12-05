// npm carries only the control plane and a trusted, exact-version release
// index. Platform binaries are fetched and verified before extraction.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {createWriteStream} from 'node:fs';
import {Readable,Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {stageRelease} from './release-integrity.mjs';
const exec=promisify(execFile);
const SHA=/^[a-f0-9]{64}$/;
const MAX=256*1024*1024;
export async function githubReleaseIndex({fetcher=fetch}={}){
 const response=await fetcher('https://github.com/lalalic/webhelm/releases/latest/download/release-index.json',{signal:AbortSignal.timeout(30000)});
 if(!response.ok)throw Error('Official WebHelm release index unavailable: '+response.status);
 const index=await response.json();
 if(index?.schema!==1||index.node_mode!=='device')throw Error('No lightweight WebHelm release published');
 selectAsset(index,index.version);
 return index;
}
export function selectAsset(index,version,platform=process.platform,arch=process.arch){
 if(index?.schema!==1||index.version!==version||!/^\d+\.\d+\.\d+$/.test(version)||!Array.isArray(index.assets))throw Error('Invalid release index');
 const matches=index.assets.filter(a=>a.platform===platform&&a.arch===arch);
 if(matches.length!==1)throw Error('No unique supported binary for '+platform+'/'+arch);
 const a=matches[0];
 const name='webhelm-'+version+'-'+platform+'-'+arch+'.tar.gz';
 const url='https://github.com/lalalic/webhelm/releases/download/v'+version+'/'+name;
 if(a.url!==url||!SHA.test(a.archive_sha256)||!SHA.test(a.manifest_sha256))throw Error('Invalid release asset identity');
 return a;
}
export async function fetchRelease(index,version,{fetcher=fetch,home=os.homedir()}={}){
 const asset=selectAsset(index,version);
 const store=path.join(home,'.local/share/webhelm/rust-releases');
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),'wh-release-download-'));
 try{
  const file=path.join(temp,'bundle.tar.gz');
  const response=await fetcher(asset.url,{signal:AbortSignal.timeout(180000),redirect:'follow'});
  if(!response.ok||!response.body)throw Error('Release download failed: '+response.status);
  if(!response.url.startsWith('https://'))throw Error('Unexpected release download protocol');
  const hash=createHash('sha256');let size=0;
  const guard=new Transform({transform(chunk,_enc,cb){
   size+=chunk.length;if(size>MAX)return cb(Error('Release archive exceeds size limit'));
   hash.update(chunk);cb(null,chunk);
  }});
  await pipeline(Readable.fromWeb(response.body),guard,createWriteStream(file,{flags:'wx',mode:0o600}));
  if(hash.digest('hex')!==asset.archive_sha256)throw Error('Release archive digest mismatch');
  const listing=(await exec('tar',['-tzf',file],{timeout:30000,maxBuffer:8_000_000})).stdout.trim().split('\n');
  for(const name of listing){
   if(!name||name.includes('\\')||name.startsWith('/')||name.split('/').includes('..')||!name.startsWith('bundle/'))throw Error('Unsafe release archive entry');
  }
  await exec('tar',['-xzf',file,'-C',temp,'--no-same-owner'],{timeout:60000,maxBuffer:1000000});
  return await stageRelease(path.join(temp,'bundle'),asset.manifest_sha256,store);
 }finally{await fs.rm(temp,{recursive:true,force:true});}
}
