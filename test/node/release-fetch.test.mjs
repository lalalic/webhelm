import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {sealRelease} from '../../runtime/release-integrity.mjs';
import {fetchRelease,selectAsset} from '../../runtime/release-fetch.mjs';
test('native release download verifies archive and sealed file inventory',async t=>{
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),'wh-fetch-test-'));
 t.after(()=>fs.rm(temp,{recursive:true,force:true}));
 const bundle=path.join(temp,'bundle');
 const files={
  'bin/node':'node','bin/webhelm-rust-dev':'rust','bin/webhelm':'cli','bin/webhelm-dev-daemon':'daemon',
  'bin/webhelm.mjs':'cli js','package.json':JSON.stringify({name:'webhelm',version:'3.0.0'}),
  'bundle-manifest.json':JSON.stringify({implementation:'rust-development',node:'v22.23.5',platform:process.platform,arch:process.arch}),
  'runtime/service-worker/bridge.mjs':'policy','runtime/action-worker/session-process.mjs':'worker',
  'runtime/extension/manifest.json':JSON.stringify({version:'3.0.0'}),'node_modules/yaml/package.json':'{}'
 };
 for(const [rel,body] of Object.entries(files)){
  const f=path.join(bundle,rel);await fs.mkdir(path.dirname(f),{recursive:true});await fs.writeFile(f,body,{mode:rel.startsWith('bin/')?0o755:0o644});
 }
 const manifest=await sealRelease(bundle);
 const archive=path.join(temp,'test.tar.gz');
 execFileSync('tar',['-czf',archive,'-C',temp,'bundle'],{env:{...process.env,COPYFILE_DISABLE:'1'}});
 const bytes=await fs.readFile(archive);
 const asset={platform:process.platform,arch:process.arch,url:'https://github.com/lalalic/webhelm/releases/download/v3.0.0/webhelm-3.0.0-'+process.platform+'-'+process.arch+'.tar.gz',
  archive_sha256:createHash('sha256').update(bytes).digest('hex'),manifest_sha256:manifest.sha256};
 const index={schema:1,version:'3.0.0',assets:[asset]};
 const fetcher=async()=>{const response=new Response(bytes);Object.defineProperty(response,'url',{value:asset.url});return response;};
 const receipt=await fetchRelease(index,'3.0.0',{home:temp,fetcher});
 assert.equal(receipt.sha256,manifest.sha256);
 await assert.rejects(fetchRelease({...index,assets:[{...asset,archive_sha256:'0'.repeat(64)}]},'3.0.0',{home:temp,fetcher}),/archive digest mismatch/);
 assert.throws(()=>selectAsset({...index,assets:[{...asset,url:'https://example.org/wrong'}]},'3.0.0'),/asset identity/);
});
