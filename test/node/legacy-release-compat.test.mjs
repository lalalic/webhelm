import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {sealRelease,verifyRelease,stageRelease} from '../../runtime/release-integrity.mjs';

async function fixture(t){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'wh-release-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const bundle=path.join(root,'bundle');
 const files={
  'bin/node':'node','bin/webhelm-rust-dev':'rust','bin/webhelm':'cli','bin/webhelm-dev-daemon':'daemon',
  'bin/webhelm.mjs':'cli js','package.json':JSON.stringify({name:'webhelm',version:'2.0.0'}),
  'bundle-manifest.json':JSON.stringify({implementation:'rust-development',node:'v22.23.5',platform:process.platform,arch:process.arch}),
  'runtime/service-worker/bridge.mjs':'policy','runtime/action-worker/session-process.mjs':'worker',
  'runtime/extension/manifest.json':JSON.stringify({version:'2.0.0'}),'node_modules/yaml/package.json':'{}'
 };
 for(const [rel,text] of Object.entries(files)){
  const f=path.join(bundle,rel);await fs.mkdir(path.dirname(f),{recursive:true});await fs.writeFile(f,text,{mode:rel.startsWith('bin/')?0o755:0o644});
 }
 return {root,bundle,store:path.join(root,'store')};
}
test('release stage verifies bytes, mode, identity; independent immutable paths',async t=>{
 const {bundle,store}=await fixture(t);
 const sealed=await sealRelease(bundle);
 await assert.rejects(verifyRelease(bundle,'0'.repeat(64)),/digest mismatch/);
 const stage=await stageRelease(bundle,sealed.sha256,store);
 assert.equal(stage.staged,true);
 assert.equal((await stageRelease(bundle,sealed.sha256,store)).staged,false);
 await fs.writeFile(path.join(bundle,'runtime/service-worker/bridge.mjs'),'changed');
 await assert.rejects(stageRelease(bundle,sealed.sha256,store),/content integrity/);
 await fs.unlink(path.join(bundle,'release-integrity.json'));
 const next=await sealRelease(bundle);
 const staged=await stageRelease(bundle,next.sha256,store);
 assert.notEqual(stage.path,staged.path);
 assert.equal((await verifyRelease(stage.path,sealed.sha256)).sha256,sealed.sha256);
 assert.equal(await fs.readFile(path.join(stage.path,'runtime/service-worker/bridge.mjs'),'utf8'),'policy');
 await fs.chmod(path.join(staged.path,'bin/node'),0o644);
 await assert.rejects(verifyRelease(staged.path,next.sha256),/content integrity/);
});
test('reject symlink and extra code in release tree',async t=>{
 const {bundle}=await fixture(t);
 await fs.symlink('/tmp',path.join(bundle,'escape'));
 await assert.rejects(sealRelease(bundle),/symlinks forbidden/);
 await fs.unlink(path.join(bundle,'escape'));
 const sealed=await sealRelease(bundle);
 await fs.writeFile(path.join(bundle,'runtime/unexpected.mjs'),'unexpected');
 await assert.rejects(verifyRelease(bundle,sealed.sha256),/content integrity/);
});
