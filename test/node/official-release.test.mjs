import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {fetchOfficialManifest,downloadOfficialBundle,releaseCatalog} from '../../runtime/official-release.mjs';
import {verifyBundleFiles,verifySignedManifest,validateBundleManifest} from '../../runtime/official-bundle.mjs';
import {installRegistryPack,OFFICIAL_SLUG} from '../../runtime/registry-packs.mjs';
const sha=v=>createHash('sha256').update(v).digest('hex');
function fixture(){
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 const code='export function actionModule(){return {run:async()=>42}}';
 const m={schema:1,manifests:{fixture:{platform:'fixture',actions:{read:{path:'actions/read.mjs',title:'Read',fields:{},output:{type:'number'}}}}},queues:{fixture:[]},sha256:sha(code)};
 m.version=sha(JSON.stringify(m)).slice(0,40);
 const receipt=JSON.stringify(m)+'\n',signature=sign(null,Buffer.from(receipt),privateKey).toString('base64');
 const envelope={receipt,signature};
 const fetch=async url=>new URL(url).pathname.endsWith('/signed-manifest.json')?Response.json(envelope):new URL(url).pathname.endsWith('/official-actions.mjs')?new Response(code):new Response('',{status:404});
 return {m,code,envelope,publicKey,fetch};
}
test('compiled release verifies signed catalog, exact version and one executable payload',async t=>{
 const f=fixture(),root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-bundle-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const options={fetch:f.fetch,publicKey:f.publicKey};
 const {metadata}=await fetchOfficialManifest(undefined,{...options,fetch:async url=>{assert.ok(new URL(url).searchParams.has('refresh'));return f.fetch(url)}});assert.deepEqual(metadata,f.m);
 assert.equal(releaseCatalog(metadata).fixture.actions[0].output.type,'number');
 await assert.rejects(fetchOfficialManifest('0'.repeat(40),options),/version mismatch/);
 await downloadOfficialBundle(f.m.version,root,options);
 assert.deepEqual(fs.readdirSync(root).sort(),['manifest.json','manifest.sig','official-actions.mjs']);
 assert.deepEqual(verifyBundleFiles(root,{publicKey:f.publicKey}),f.m);
 fs.appendFileSync(path.join(root,'official-actions.mjs'),'// tamper');
 assert.throws(()=>verifyBundleFiles(root,{publicKey:f.publicKey}),/digest mismatch/);
 assert.throws(()=>verifySignedManifest(f.envelope.receipt+' ',f.envelope.signature,f.publicKey),/signature/);
 assert.throws(()=>validateBundleManifest({...f.m,version:'0'.repeat(40)}),/version mismatch/);
});
test('signed pack download cannot activate corrupted or busy release',async t=>{
 const f=fixture(),root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-bundle-stage-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const options={root,fetch:f.fetch,publicKey:f.publicKey};
 const active=path.join(root,OFFICIAL_SLUG,'current');
 await assert.rejects(installRegistryPack(OFFICIAL_SLUG,f.m.version,{...options,fetch:async url=>url.endsWith('.mjs')?new Response('tamper'):f.fetch(url)}),/digest mismatch/);
 assert.equal(fs.existsSync(active),false);
 await assert.rejects(installRegistryPack(OFFICIAL_SLUG,f.m.version,{...options,beforeActivate(){throw Error('busy')}}),/busy/);
 assert.equal(fs.existsSync(active),false);
 const receipt=await installRegistryPack(OFFICIAL_SLUG,f.m.version,options);
 assert.equal(receipt.version,f.m.version);assert.equal(fs.realpathSync(active),fs.realpathSync(receipt.path));
 assert.deepEqual(fs.readdirSync(receipt.path).sort(),['manifest.json','manifest.sig','official-actions.mjs']);
});
