import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pairRegistryDevice,pairedToken,registryEntitlements,unpairRegistryDevice} from '../../runtime/registry-account.mjs';
test('pairing isolates the credential by registry origin, never returns a token, and revokes before removing',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-device-'));
 const base='https://webhelm-cloud-staging.lalalic-48f.workers.dev',token='whd_'+'f'.repeat(64);
 let revoked=false;
 const fetcher=async(url,init)=>{
   assert.ok(url.startsWith(base+'/api/v1/'));
   assert.equal(init.redirect,'error');
   if(url.endsWith('/redeem'))return Response.json({token},{status:201});
   assert.equal(init.headers.authorization,'Bearer '+token);
   if(url.endsWith('/revoke')){revoked=true;return Response.json({revoked:true})}
   return Response.json({entitlements:[]});
 };
 try{
  const options={root,base,fetcher};
  assert.deepEqual(await pairRegistryDevice('a'.repeat(48),options),{paired:true,origin:base});
  const dir=path.join(root,'registry-accounts'),file=path.join(dir,fs.readdirSync(dir)[0]);
  assert.equal(fs.statSync(file).mode&0o777,0o600);
  assert.equal(pairedToken(base,root),token);
  assert.equal(pairedToken('https://webhelm.qili2.com',root),undefined);
  assert.equal(pairedToken('https://example.test',root),undefined);
  await assert.rejects(pairRegistryDevice('b'.repeat(48),options),/already paired/);
  assert.deepEqual(await registryEntitlements(options),{entitlements:[]});
  await unpairRegistryDevice(options);
  assert.equal(revoked,true);assert.equal(fs.existsSync(file),false);
 }finally{fs.rmSync(root,{recursive:true,force:true})}
});
