import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {installRegistryPack, rollbackRegistryPack} from '../../runtime/registry-packs.mjs';

test('free registry packs install, update and rollback without an Actions checkout', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'webhelm-registry-test-'));
  try {
    const source = path.join(root, 'source');
    const installRoot = path.join(root, 'installed');
    mkdirSync(source);
    writeFileSync(path.join(source, 'action.txt'), 'synthetic free action');
    const archivePath = path.join(root, 'pack.tar.gz');
    execFileSync('tar', ['-czf', archivePath, '-C', source, 'action.txt']);
    const archive = readFileSync(archivePath);
    const {publicKey, privateKey} = generateKeyPairSync('ed25519');
    const key = publicKey.export({format:'der', type:'spki'}).subarray(-32).toString('base64');
    const manifestFor = (version, overrides = {}) => {
      const manifest = {slug:'synthetic', version, runtime_min:'1.0.0', runtime_max:'2.0.0',
        sha256:createHash('sha256').update(archive).digest('hex'), size_bytes:archive.length,
        files:[{path:'action.txt',sha256:createHash('sha256').update('synthetic free action').digest('hex'),size_bytes:Buffer.byteLength('synthetic free action')}], key_id:createHash('sha256').update(Buffer.from(key,'base64')).digest('hex').slice(0,24), ...overrides};
      manifest.signature = sign(null, Buffer.from(JSON.stringify(Object.fromEntries(Object.keys(manifest).sort().map(name => [name,manifest[name]])))), privateKey).toString('hex');
      return manifest;
    };
    let manifest = manifestFor('1.0.0');
    let artifactStatus = 200;
    const fetcher = async url => {
      if (url.endsWith('/public-key')) return Response.json({key});
      if (url.endsWith('/manifest')) return Response.json(manifest);
      if (url.endsWith('/artifact')) return new Response(artifactStatus === 200 ? archive : null, {status:artifactStatus});
      throw Error(`unexpected URL ${url}`);
    };
    const options = {root:installRoot, runtime:'1.0.60', base:'https://example.test', publicKey:key, fetch:fetcher};
    await installRegistryPack('synthetic', '1.0.0', options);
    assert.equal(readFileSync(path.join(installRoot, 'synthetic', 'current', 'action.txt'), 'utf8'), 'synthetic free action');
    manifest = manifestFor('2.0.0');
    await installRegistryPack('synthetic', '2.0.0', options);
    assert.equal(JSON.parse(readFileSync(path.join(installRoot, 'synthetic', 'current', 'manifest.json'))).version, '2.0.0');
    assert.throws(() => rollbackRegistryPack('synthetic', '3.0.0', options));
    assert.throws(()=>rollbackRegistryPack('synthetic','1.0.0',{...options,runtime:'3.0.0'}),/runtime incompatible/);
    rollbackRegistryPack('synthetic', '1.0.0', options);
    assert.equal(JSON.parse(readFileSync(path.join(installRoot, 'synthetic', 'current', 'manifest.json'))).version, '1.0.0');
    await assert.rejects(installRegistryPack('synthetic', '2.0.0', options), /already installed/);
    manifest = {...manifestFor('3.0.0'), sha256:'0'.repeat(64)};
    await assert.rejects(installRegistryPack('synthetic', '3.0.0', options), /signature/);
    manifest = manifestFor('3.0.0', {sha256:'0'.repeat(64)});
    await assert.rejects(installRegistryPack('synthetic', '3.0.0', options), /integrity/);
    manifest = manifestFor('3.0.0', {files:[{path:'../escape'}]});
    await assert.rejects(installRegistryPack('synthetic', '3.0.0', options), /invalid pack manifest/);
    manifest = manifestFor('3.0.0', {runtime_min:'3.0.0'});
    await assert.rejects(installRegistryPack('synthetic', '3.0.0', options), /runtime incompatible/);
    manifest = manifestFor('3.0.0');
    artifactStatus = 403;
    await assert.rejects(installRegistryPack('synthetic', '3.0.0', options), /pack request failed: 403/);
    await assert.rejects(installRegistryPack('synthetic', '../bad', options), /invalid pack identifier/);
    assert.equal(JSON.parse(readFileSync(path.join(installRoot, 'synthetic', 'current', 'manifest.json'))).version, '1.0.0');
  } finally { rmSync(root, {recursive:true, force:true}); }
});


test('pack help works without browser setup',async()=>{
  const {cliHelp}=await import('../../runtime/cli-help.mjs');
  assert.match(cliHelp(['pack']),/manage signed registry/);
  assert.match(cliHelp(['pack','install']),/Verify|verify/);
  assert.match(cliHelp(['pack','rollback']),/compatibility/);
});
