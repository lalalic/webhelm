import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync,readdirSync,mkdtempSync,rmSync,existsSync,writeFileSync,mkdirSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {stageExtension,extensionVersion,EXTENSION_HOME,EXTENSION_ID,ensureExtensionLoaded} from '../../runtime/extension-manager.mjs';
import {chromeMajorFromVersion,chromeLaunchArgs,chromeMajor} from '../../runtime/chrome.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const source=path.join(root,'runtime/extension');

test('bundled MV3 extension parses before npm publication',()=>{
  assert.equal(extensionVersion,JSON.parse(readFileSync(path.join(source,'manifest.json'),'utf8')).version);
  for(const name of ['service-worker.mjs','workspace-manager.mjs','workspace-page.mjs','control-channel.mjs','control-rpc.mjs','design-mode.mjs','site-registry.mjs','workspace-summary.mjs','session-badge.mjs','popup.mjs']){
    const r=spawnSync(process.execPath,['--check',path.join(source,name)],{encoding:'utf8'});
    assert.equal(r.status,0,`${name}: ${r.stderr}`);
  }
});

test('daemon stages extension at stable path, idempotent, replaces stale valid content',t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'webhelm-extension-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const destination=path.join(dir,'extension');
  mkdirSync(path.join(dir,'.git/info'),{recursive:true});
  writeFileSync(path.join(dir,'.git/info/exclude'),'# local rules\n');
  const first=stageExtension(destination);
  assert.equal(first.updated,true);
  assert.deepEqual(readdirSync(destination).sort(),readdirSync(source).sort());
  assert.deepEqual(readdirSync(path.join(destination,"icons")).sort(),readdirSync(path.join(source,"icons")).sort());
  assert.equal(stageExtension(destination).updated,false);
  writeFileSync(path.join(destination,'helm.html'),'outdated but same identity');
  assert.equal(stageExtension(destination).updated,true);
  assert.equal(readFileSync(path.join(destination,'helm.html'),'utf8'),readFileSync(path.join(source,'helm.html'),'utf8'));
  assert.match(readFileSync(path.join(dir,'.git/info/exclude'),'utf8'),/\/extension\//);
  assert.equal(readdirSync(dir).some(n=>n.includes('stage-')||n.includes('backup-')),false);
});

test('daemon verifies modern Chrome extension and installs via browser CDP when missing',async t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'webhelm-cdp-mock-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const extensionDir=path.join(dir,'extension');
  const calls=[];let installed=false;
  const b={async send(method,params={},sid){calls.push(method);if(method==='Extensions.getExtensions')return {extensions:installed?[{id:EXTENSION_ID,enabled:true,version:extensionVersion,path:extensionDir}]:[]};
    if(method==='Extensions.loadUnpacked'){installed=true;return {id:EXTENSION_ID}};
    if(method==='Target.getTargets')return {targetInfos:[{targetId:'worker',type:'service_worker',url:`chrome-extension://${EXTENSION_ID}/service-worker.mjs`}]};
    if(method==='Target.attachToTarget')return {sessionId:'attached'};
    if(method==='Runtime.evaluate')return {result:{value:extensionVersion}};
    return {};
  }};
  const response=await ensureExtensionLoaded(b,{extensionDir});
  assert.equal(response.method,'cdp');
  assert.ok(calls.includes('Extensions.loadUnpacked'));
  calls.length=0;await ensureExtensionLoaded(b,{extensionDir});
  assert.ok(!calls.includes('Extensions.loadUnpacked'),'do not reload on every request');
});

test('extension content change at same path and manifest version triggers reload',async t=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'webhelm-reload-on-content-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const extensionDir=path.join(root,'extension');
  stageExtension(extensionDir);
  writeFileSync(path.join(extensionDir,'helm.html'),'valid identity but stale content');
  let reloads=0;
  const b={async send(method){
    if(method==='Extensions.getExtensions')return {extensions:[{id:EXTENSION_ID,enabled:true,version:extensionVersion,path:extensionDir}]};
    if(method==='Extensions.loadUnpacked'){reloads++;return {id:EXTENSION_ID}};
    if(method==='Target.getTargets')return {targetInfos:[{targetId:'worker',type:'service_worker',url:`chrome-extension://${EXTENSION_ID}/service-worker.mjs`}]};
    if(method==='Target.attachToTarget')return {sessionId:'attached'};
    if(method==='Runtime.evaluate')return {result:{value:extensionVersion}};
    return {};
  }};
  await ensureExtensionLoaded(b,{extensionDir});
  assert.equal(reloads,1);
  await ensureExtensionLoaded(b,{extensionDir});
  assert.equal(reloads,1,'unchanged extension must not reload repeatedly');
});

test('Chrome 138 uses launch flags; incorrect running extension is rejected',async t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'webhelm-chrome138-mock-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const extensionDir=path.join(dir,'extension');
  const b={async send(method){if(method==='Extensions.getExtensions')throw Error('Method not available');
    if(method==='Target.getTargets')return {targetInfos:[{targetId:'worker',type:'service_worker',url:`chrome-extension://${EXTENSION_ID}/service-worker.mjs`}]};
    if(method==='Target.attachToTarget')return {sessionId:'attached'};
    if(method==='Runtime.evaluate')return {result:{value:extensionVersion}};
    return {};
  }};
  assert.equal((await ensureExtensionLoaded(b,{extensionDir})).method,'startup-flags');
  b.send=async function(method){if(method==='Extensions.getExtensions')throw Error('Method not available');
    if(method==='Target.getTargets')return {targetInfos:[{targetId:'worker',type:'service_worker',url:`chrome-extension://${EXTENSION_ID}/service-worker.mjs`}]};
    if(method==='Target.attachToTarget')return {sessionId:'attached'};
    if(method==='Runtime.evaluate')return {result:{value:'0.3.1'}};
    return {};
  };
  await assert.rejects(ensureExtensionLoaded(b,{extensionDir}),/Chrome has extension 0.3.1/);
});

test('Chrome 138 uses startup compatibility flags, Chrome 156 uses CDP only',()=>{
  const flags=chromeLaunchArgs('/profile',9222,'/local/extension',chromeMajorFromVersion('Google Chrome 138.0.7204.183'));
  assert.ok(flags.includes('--load-extension=/local/extension'));
  assert.ok(flags.includes('--enable-features=WebMCP'));
  assert.ok(flags.includes('--disable-features=DisableLoadExtensionCommandLineSwitch'));
  const modern=chromeLaunchArgs('/profile',9222,'/local/extension',chromeMajorFromVersion('Google Chrome 156.0.8078.80'));
  assert.ok(!modern.some(a=>a.startsWith('--load-extension=')));
  assert.ok(!modern.some(a=>a.includes('DisableLoadExtensionCommandLineSwitch')));
  assert.ok(modern.includes('--user-data-dir=/profile'));
  assert.ok(modern.includes('--enable-features=WebMCP'));
  assert.ok(modern.includes('--remote-debugging-port=9222'));
  assert.equal(chromeMajorFromVersion('Google Chrome for Testing 138.0.7204.183'),138);
  assert.throws(()=>chromeMajorFromVersion('unknown browser'),/Cannot determine/);
});

test('macOS version detection reads resolved bundle plist without executing Chrome',()=>{
  const executable='/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
  const calls=[];
  for(const version of ['138.0.7204.184','158.0.8127.108']){
    assert.equal(chromeMajor('/custom/chrome',{platform:'darwin',realpath:p=>{
      assert.equal(p,'/custom/chrome');return executable;
    },exec:(file,args,options)=>{
      calls.push(file);
      assert.equal(file,'/usr/libexec/PlistBuddy');
      assert.deepEqual(args,['-c','Print :CFBundleShortVersionString','/Applications/Google Chrome for Testing.app/Contents/Info.plist']);
      assert.equal(options.timeout,5000);return version+'\n';
    }}),Number(version.split('.')[0]));
  }
  assert.deepEqual(calls,['/usr/libexec/PlistBuddy','/usr/libexec/PlistBuddy']);
});

test('macOS missing or malformed bundle metadata fails without launching Chrome',()=>{
  const path='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  for(const exec of [()=>{throw Error('plist unavailable');},()=> '158bad',()=> '4.1.2']){
    let count=0;
    assert.throws(()=>chromeMajor(path,{platform:'darwin',realpath:p=>p,exec:(file,...args)=>{
      count++;assert.equal(file,'/usr/libexec/PlistBuddy');return exec(file,...args);
    }}));
    assert.equal(count,1);
  }
  assert.throws(()=>chromeMajor('/tmp/chrome',{platform:'darwin',realpath:p=>p,exec:()=>assert.fail('must not execute')}),/application bundle/);
});

test('non-macOS retains executable version probing',()=>{
  assert.equal(chromeMajor('/usr/bin/chromium',{platform:'linux',exec:(file,args)=>{
    assert.equal(file,'/usr/bin/chromium');assert.deepEqual(args,['--version']);return 'Chromium 138.0.7204.184\n';
  }}),138);
});

test('Chrome-reported canonical extension path avoids redundant reload',async t=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'webhelm-canonical-path-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const ext=path.join(root,'extension');
  stageExtension(ext);
  // macOS may report /private/var while our configured path is /var.
  const canonical=await import('node:fs').then(fs=>fs.realpathSync(ext));
  let reloads=0;
  const fake={async send(method){
    if(method==='Extensions.getExtensions')return {extensions:[{
      id:EXTENSION_ID,enabled:true,version:extensionVersion,path:canonical,
    }]};
    if(method==='Extensions.loadUnpacked'){reloads++;return {id:EXTENSION_ID}};
    if(method==='Target.getTargets')return {targetInfos:[{
      targetId:'worker',type:'service_worker',
      url:`chrome-extension://${EXTENSION_ID}/service-worker.mjs`,
    }]};
    if(method==='Target.attachToTarget')return {sessionId:'test'};
    if(method==='Runtime.evaluate')return {result:{value:extensionVersion}};
    return {};
  }};
  const result=await ensureExtensionLoaded(fake,{extensionDir:ext});
  assert.equal(result.method,'cdp');
  assert.equal(reloads,0);
});

test('source-mode extension resolves directly to source without staging',()=>{
  const snippet=`import {stageExtension,EXTENSION_HOME} from ${JSON.stringify(new URL('../../runtime/extension-manager.mjs',import.meta.url).href)};
import fs from 'node:fs';
const result=stageExtension();
console.log(JSON.stringify({source:fs.realpathSync(EXTENSION_HOME),path:fs.realpathSync(result.path),sourceMode:result.sourceMode,updated:result.updated}));`;
  const child=spawnSync(process.execPath,['--input-type=module','--eval',snippet],{
    encoding:'utf8',env:{...process.env,WEBHELM_SOURCE_MODE:'1',WEBHELM_EXTENSION_HOME:''},
  });
  assert.equal(child.status,0,child.stderr);
  const state=JSON.parse(child.stdout.trim());
  assert.equal(state.source,path.resolve(source));
  assert.equal(state.path,path.resolve(source));
  assert.equal(state.sourceMode,true);
  assert.equal(state.updated,false);
});
