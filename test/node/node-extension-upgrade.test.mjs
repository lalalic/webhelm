import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {EXTENSION_ID,stageExtension,extensionVersion} from '../../runtime/extension-manager.mjs';
import {connectInstalledExtension,updateInstalledExtension} from '../../runtime/core/control/extension-release.mjs';
import {startIdleHost} from '../../runtime/idle-host.mjs';
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-node-extension-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const dir=path.join(root,'extension');stageExtension(dir);
 const mf=path.join(dir,'manifest.json'),m=JSON.parse(fs.readFileSync(mf,'utf8'));m.version='3.0.13';fs.writeFileSync(mf,JSON.stringify(m));
 return {root,dir,mf};
}
test('Runtime start keeps prior Extension version without staging or loadUnpacked',async t=>{
 const {dir,mf}=fixture(t),calls=[];
 const browser={send:async(method)=>{calls.push(method);return {extensions:[{id:EXTENSION_ID,enabled:true,version:'3.0.13',path:dir}]}}};
 const r=await connectInstalledExtension(browser,{reused:true},{dir});
 assert.equal(r.version,'3.0.13');assert.equal(JSON.parse(fs.readFileSync(mf)).version,'3.0.13');
 assert.deepEqual(calls,['Extensions.getExtensions']);
});
test('explicit Extension upgrade migrates once, reloads directly, and rolls back on failure',async t=>{
 const {dir,mf}=fixture(t),calls=[];
 const base={dir,observe:async()=>JSON.parse(fs.readFileSync(mf)).version,migrate:async()=>{calls.push('migrate');return {moved:[]}},restore:async()=>calls.push('restore')};
 await assert.rejects(updateInstalledExtension('fixture',{...base,reload:async(_,v)=>{calls.push(v);if(v===extensionVersion)throw Error('reload failed')}}),/reload failed/);
 assert.equal(JSON.parse(fs.readFileSync(mf)).version,'3.0.13');
 assert.deepEqual(calls,['migrate',extensionVersion,'3.0.13','restore']);
 calls.length=0;
 assert.equal((await updateInstalledExtension('fixture',{...base,reload:async(_,v)=>calls.push(v)})).updated,true);
 assert.deepEqual(calls,['migrate',extensionVersion]);
 calls.length=0;
 assert.equal((await updateInstalledExtension('fixture',{...base,reload:async(_,v)=>calls.push(v)})).updated,false);
 assert.deepEqual(calls,[]);
});
test('persistent Idle server exposes only the public asset allowlist',async t=>{
 const {dir}=fixture(t),server=await startIdleHost(dir,{port:0});t.after(()=>new Promise(r=>server.close(r)));
 const origin='http://127.0.0.1:'+server.address().port;
 assert.equal(await (await fetch(origin+'/health')).text(),'webhelm-idle-v1');
 const page=await fetch(origin+'/helm.html?role=idle&workspace=WeChat');
 assert.equal(page.status,200);assert.equal(page.headers.get('x-frame-options'),'DENY');
 const csp=page.headers.get('content-security-policy');
 assert.match(csp,/connect-src 'self' https:\/\/api\.qili2\.com;/);
 assert.doesNotMatch(csp,/webhelm-commerce-production/);
 assert.match(csp,/img-src 'self' https: blob: data:/);
 assert.equal((await fetch(origin+'/manifest.json')).status,404);
 assert.equal((await fetch(origin+'/service-worker.mjs')).status,404);
 assert.equal((await fetch(origin+'/health',{method:'POST'})).status,403);
 assert.equal((await fetch(origin+'/helm.html',{method:'HEAD'})).status,200);
});

test('first named Profile recovers a nonstarting worker exactly once; default and initialized profiles are never reloaded',async()=>{
 const {initializeProfileIdle}=await import('../../runtime/core/control/profile-startup.mjs');
 const failure=Object.assign(Error('Extension worker unavailable'),{idleReadinessFailure:true});
 const dir='/fixture/extension',calls=[];
 const browser={send:async(method,args)=>{calls.push(method);return method==='Extensions.getExtensions'?{extensions:[{id:EXTENSION_ID,enabled:true,path:dir}]}:{id:EXTENSION_ID}}};
 let tries=0;
 const opts={profile:'work',allowRecovery:true,dir,readPort:()=>null,configure:async()=>{if(++tries===1)throw failure;return 'idle-host'}};
 assert.equal(await initializeProfileIdle(browser,{endpoint:'fixture'},opts),'idle-host');
 assert.deepEqual(calls,['Extensions.getExtensions','Extensions.loadUnpacked']);
 for(const extra of [{profile:'default'},{readPort:()=>12345},{allowRecovery:false},{existing:{}},{configure:async()=>{throw Error('port occupied')}}]){
  calls.length=0;tries=0;
  await assert.rejects(initializeProfileIdle(browser,{endpoint:'fixture'},{...opts,...extra}));
  assert.deepEqual(calls,[]);
 }
});


test('missing unpacked extension is restored on a proven fresh managed Chrome or authorized idle named reconnect',async t=>{
 const {dir}=fixture(t),calls=[];
 const browser={send:async(method,args)=>{calls.push(method);return method==='Extensions.getExtensions'?{extensions:[]}:{id:EXTENSION_ID}}};
 assert.equal((await connectInstalledExtension(browser,{reused:false},{dir})).method,'initial-install');
 assert.equal((await connectInstalledExtension(browser,{reused:true},{dir,allowMissing:true})).method,'restore-missing');
 await assert.rejects(connectInstalledExtension(browser,{reused:true},{dir}),/mismatch/);
 const disabled={send:async(method)=>{assert.equal(method,'Extensions.getExtensions');return {extensions:[{id:EXTENSION_ID,enabled:false,version:'3.0.13',path:dir}]}}};
 await assert.rejects(connectInstalledExtension(disabled,{reused:false},{dir,allowMissing:true}),/mismatch/);
 assert.deepEqual(calls,['Extensions.getExtensions','Extensions.loadUnpacked','Extensions.getExtensions','Extensions.loadUnpacked','Extensions.getExtensions']);
});
