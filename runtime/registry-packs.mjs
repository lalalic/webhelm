import {createHash, createPublicKey, verify} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {gunzipSync} from 'node:zlib';
import {existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VERSION = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const MAX_ARCHIVE = 10_000_000;
const PRODUCTION_REGISTRY = "https://webhelm.qili2.com";
const PRODUCTION_PUBLIC_KEY = "b4G3q0nBwlykgRNwZ+oMw+vSAX1Ie26BzC1LJVS9CtI=";
function trustedKey(base,options){return options.publicKey || process.env.WEBHELM_PACK_PUBLIC_KEY || (base.replace(/\/$/,"")===PRODUCTION_REGISTRY?PRODUCTION_PUBLIC_KEY:null)}
export const defaultRoot = () => path.resolve(process.env.WEBHELM_PACKS_HOME || path.join(os.homedir(), '.local', 'webhelm', 'registry-packs'));
const parts = value => value.split(/[-+]/)[0].split('.').map(Number);
const compare = (a, b) => { const left = parts(a), right = parts(b); for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] - right[i]; return 0; };

function verifyManifest(manifest, keyBase64, slug, version, runtime) {
  if (!manifest || manifest.slug !== slug || manifest.version !== version || !VERSION.test(manifest.runtime_min) ||
      (manifest.runtime_max && !VERSION.test(manifest.runtime_max)) || !/^[a-f0-9]{64}$/.test(manifest.sha256) ||
      !/^[a-f0-9]{128}$/.test(manifest.signature) || !Number.isInteger(manifest.size_bytes) ||
      manifest.size_bytes < 1 || manifest.size_bytes > MAX_ARCHIVE || !Array.isArray(manifest.files) ||
      !manifest.files.length || manifest.files.length>1000 || new Set(manifest.files.map(f=>f.path)).size!==manifest.files.length || manifest.files.some(file => !/^[a-f0-9]{64}$/.test(file.sha256||'') || !Number.isInteger(file.size_bytes) || file.size_bytes<0 || typeof file.path !== 'string' || !file.path ||
        file.path === 'manifest.json' || !/^[a-zA-Z0-9_./-]+$/.test(file.path) || file.path.startsWith('/') || file.path.split('/').includes('.') || file.path.includes('..') || file.path.includes('\0') || file.path.split('/').includes('')))
    throw Error('invalid pack manifest');
  if (compare(runtime, manifest.runtime_min) < 0 || (manifest.runtime_max && compare(runtime, manifest.runtime_max) > 0))
    throw Error('runtime incompatible');
  const raw = Buffer.from(keyBase64, 'base64');
  if (raw.length !== 32) throw Error('invalid pack public key');
  if (manifest.key_id!==createHash('sha256').update(raw).digest('hex').slice(0,24))throw Error('pack signing key ID mismatch');
  const key = createPublicKey({key:Buffer.concat([Buffer.from('302a300506032b6570032100','hex'), raw]), format:'der', type:'spki'});
  const canonical = JSON.stringify(Object.fromEntries(Object.keys(manifest).sort().filter(name => name !== 'signature').map(name => [name, manifest[name]])));
  if (!verify(null, Buffer.from(canonical), key, Buffer.from(manifest.signature, 'hex'))) throw Error('invalid pack signature');
}

function verifyArchive(archive, manifest) {
  if (createHash('sha256').update(archive).digest('hex') !== manifest.sha256 || archive.length !== manifest.size_bytes)
    throw Error('pack artifact integrity mismatch');
  gunzipSync(archive, {maxOutputLength:30_000_000});
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'webhelm-pack-'));
  try {
    const archivePath = path.join(temporary, 'archive.tar.gz');
    writeFileSync(archivePath, archive, {mode:0o600});
    const names = execFileSync('tar', ['-tzf', archivePath], {encoding:'utf8'}).trim().split('\n');
    const types = execFileSync('tar', ['-tvzf', archivePath], {encoding:'utf8'}).trim().split('\n');
    const expected = new Set(manifest.files.map(file => file.path));
    const actual = new Set(names.map(name => name.startsWith('./') ? name.slice(2) : name));
    if (types.length !== names.length || types.some(line => !line.startsWith('-')) ||
        actual.size !== expected.size || names.length !== expected.size ||
        [...actual].some(name => !name || name.startsWith('/') || name.includes('..') || name.includes('\0') ||
          name.split('/').includes('') || !expected.has(name))) throw Error('unsafe pack archive');
    return archivePath;
  } catch (error) { rmSync(temporary, {recursive:true, force:true}); throw error; }
}

async function download(url, options = {}) {
  const response = await (options.fetch || fetch)(url, {headers:options.headers, redirect:'error', signal:AbortSignal.timeout(30000)});
  if (!response.ok) throw Error(`pack request failed: ${response.status}`);
  const limit = options.limit || MAX_ARCHIVE;
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > limit) throw Error('pack response too large');
  const reader = response.body?.getReader();
  if (!reader) throw Error('pack response has no body');
  const chunks = [];
  let size = 0;
  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { await reader.cancel(); throw Error('pack response too large'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size);
}

export async function installRegistryPack(slug, version, options = {}) {
  if (!SLUG.test(slug) || !VERSION.test(version)) throw Error('invalid pack identifier');
  const runtime = options.runtime;
  if (!VERSION.test(runtime || '')) throw Error('invalid runtime version');
  const base = options.base || 'https://webhelm.qili2.com';
  const registryUrl=new URL(base);
  if (registryUrl.protocol!=='https:' || registryUrl.username || registryUrl.password || registryUrl.pathname!=='/' || registryUrl.search || registryUrl.hash) throw Error('pack registry requires a plain HTTPS origin');
  const root = options.root || defaultRoot();
  const versionDir = path.join(root, slug, 'versions', version);
  const current = path.join(root, slug, 'current');
  if (existsSync(versionDir)) throw Error('pack version already installed');
  if (existsSync(current)) {
    const installed = JSON.parse(readFileSync(path.join(current, 'manifest.json'), 'utf8'));
    if (compare(version, installed.version) <= 0) throw Error('use rollback to select an older pack version');
  }
  const prefix = `${base.replace(/\/$/, '')}/api/v1/packs`;
  const key = trustedKey(base,options);
  if (!key) throw Error('trusted pack signing public key required (WEBHELM_PACK_PUBLIC_KEY)');
  const manifest = JSON.parse((await download(`${prefix}/${slug}/versions/${version}/manifest`, {...options, limit:65536})).toString());
  verifyManifest(manifest, key, slug, version, runtime);
  const headers = options.token ? {authorization:`Bearer ${options.token}`} : undefined;
  const archive = await download(`${prefix}/${slug}/versions/${version}/artifact`, {...options, headers});
  const archivePath = verifyArchive(archive, manifest);
  const temporary = `${versionDir}.tmp-${process.pid}`;
  try {
    mkdirSync(path.dirname(versionDir), {recursive:true});
    rmSync(temporary, {recursive:true, force:true});
    mkdirSync(temporary);
    execFileSync('tar', ['-xzf', archivePath, '-C', temporary]);
    for (const file of manifest.files) {
      const bytes=readFileSync(path.join(temporary,file.path));
      if (createHash('sha256').update(bytes).digest('hex')!==file.sha256) throw Error('file hash mismatch');
      if (bytes.length!==file.size_bytes) throw Error('file size mismatch');
    }
    writeFileSync(path.join(temporary, 'manifest.json'), JSON.stringify(manifest));
    renameSync(temporary, versionDir);
    const link = `${current}.tmp-${process.pid}`;
    rmSync(link, {force:true});
    symlinkSync(versionDir, link);
    renameSync(link, current);
    return {slug, version, path:versionDir};
  } finally {
    rmSync(temporary, {recursive:true, force:true});
    rmSync(path.dirname(archivePath), {recursive:true, force:true});
  }
}

export function rollbackRegistryPack(slug, version, options = {}) {
  if (!SLUG.test(slug) || !VERSION.test(version)) throw Error('invalid pack identifier');
  const root = options.root || defaultRoot();
  const target = path.join(root, slug, 'versions', version);
  const manifest = JSON.parse(readFileSync(path.join(target, 'manifest.json'), 'utf8'));
  if (manifest.slug !== slug || manifest.version !== version) throw Error('rollback pack mismatch');
  const key=trustedKey(options.base || PRODUCTION_REGISTRY,options);
  if(!key)throw Error('trusted pack signing public key required');
  verifyManifest(manifest,key,slug,version,options.runtime || manifest.runtime_min);
  for(const file of manifest.files){
    const bytes=readFileSync(path.join(target,file.path));
    if(bytes.length!==file.size_bytes||createHash('sha256').update(bytes).digest('hex')!==file.sha256)throw Error('rollback file integrity mismatch');
  }
  const current = path.join(root, slug, 'current');
  const link = `${current}.tmp-${process.pid}`;
  rmSync(link, {force:true});
  symlinkSync(target, link);
  renameSync(link, current);
  return {slug, version, path:target};
}
