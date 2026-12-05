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
 assert.equal((await fetch(origin+'/manifest.json')).status,404);
 assert.equal((await fetch(origin+'/service-worker.mjs')).status,404);
 assert.equal((await fetch(origin+'/health',{method:'POST'})).status,403);
 assert.equal((await fetch(origin+'/helm.html',{method:'HEAD'})).status,200);
});
