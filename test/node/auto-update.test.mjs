import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {compareVersions,upgradeRuntime,npmLatest,downloadIndex} from '../../runtime/auto-update.mjs';
import {activateRuntime,currentRuntimePath,migrateLegacyRuntimeCli,stageRuntimeForLoginGuard,installRuntimeUpdate} from '../../runtime/login-guard.mjs';

const source=fileURLToPath(new URL('../../',import.meta.url));
const tempHome=()=>fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-autoupgrade-test-'));
test('versions compare numerically and reject malformed npm versions',()=>{
  assert.equal(compareVersions('1.0.100','1.0.99'),1);
  assert.equal(compareVersions('1.0.3','1.0.3'),0);
  assert.equal(compareVersions('1.1.0','1.2.0'),-1);
  assert.throws(()=>compareVersions('latest','1.0.1'),/Invalid Runtime version/);
  assert.throws(()=>compareVersions('1.0.1-beta','1.0.1'),/Invalid Runtime version/);
});

test('hourly LaunchAgent uses staged Runtime, never npm cache or source checkout',()=>{
  const home=tempHome();
  try{
    const staged=stageRuntimeForLoginGuard({home,source});
    const current=activateRuntime(staged.path,{home});
    const cliPath=path.join(current.path,'bin/webhelm.mjs');
    const a=installRuntimeUpdate({home,platform:'darwin',apply:false,cliPath,nodePath:'/opt/node'});
    assert.equal(a.status,'staged');
    const data=fs.readFileSync(a.path,'utf8');
    assert.match(data,/<integer>3600<\/integer>/);
    assert.match(data,/<string>upgrade<\/string>/);
    assert.ok(data.includes(cliPath));
    assert.doesNotMatch(data,/_npx|webhelm@latest/);
    assert.equal(installRuntimeUpdate({home,platform:'darwin',apply:false,cliPath,nodePath:'/opt/node'}).updated,false);
    assert.equal(installRuntimeUpdate({home,platform:'darwin',sourceMode:true}).status,'disabled');
  }finally{fs.rmSync(home,{recursive:true,force:true});}
});

test('legacy global CLI migrates pinned runtime link, preserving all foreign links',()=>{
  const home=tempHome();
  try {
    const old=stageRuntimeForLoginGuard({home,source});
    activateRuntime(old.path,{home});
    const globalBin=path.join(home,'.local/bin');
    fs.mkdirSync(globalBin,{recursive:true});
    const cli=path.join(globalBin,'webhelm');
    fs.symlinkSync(path.join(old.path,'bin/webhelm.mjs'),cli);
    const result=migrateLegacyRuntimeCli({home});
    assert.equal(result.status,'migrated');
    assert.equal(fs.readlinkSync(cli),path.join(currentRuntimePath(home),'bin/webhelm.mjs'));
    assert.equal(migrateLegacyRuntimeCli({home}).status,'preserved');
    fs.unlinkSync(cli);
    fs.symlinkSync(path.join(home,'.agents/skills/webhelm/bin/webhelm'),cli);
    assert.equal(migrateLegacyRuntimeCli({home}).status,'preserved');
    assert.equal(fs.readlinkSync(cli),path.join(home,'.agents/skills/webhelm/bin/webhelm'));
    fs.unlinkSync(cli);
    fs.writeFileSync(cli,'#!/bin/sh\n');
    assert.equal(migrateLegacyRuntimeCli({home}).reason,'unmanaged_cli');
    assert.equal(fs.readFileSync(cli,'utf8'),'#!/bin/sh\n');
  }finally{fs.rmSync(home,{recursive:true,force:true});}
});


test('restart policy permits only explicit zero-blocker receipts; legacy and uncertain state defer',async()=>{
 const {sessionsPermitRestart}=await import('../../runtime/engine-selection.mjs');
 assert.equal(await sessionsPermitRestart(()=>{throw Error('unexpected')},0),true);
 assert.equal(await sessionsPermitRestart(async()=>({restart_allowed:true,blocking_session_count:0,blocking_lease_count:0}),1),true);
 for(const state of [{},{restart_allowed:true,blocking_session_count:0},{restart_allowed:true,blocking_session_count:1,blocking_lease_count:0},{restart_allowed:true,blocking_session_count:0,blocking_lease_count:1}]){
  assert.equal(await sessionsPermitRestart(async()=>state,1),false);
 }
 assert.equal(await sessionsPermitRestart(async()=>{throw Error('unsupported')},1),false);
});

test('force is explicit and not an implicit downgrade or browser restart',async()=>{
 const prior=process.env.WEBHELM_SOURCE_MODE;
 try{
  process.env.WEBHELM_SOURCE_MODE='1';
  const result=await upgradeRuntime({force:true,latest:async()=>{throw Error('No download for source');}});
  assert.equal(result.status,'source_checkout');
 }finally{
  if(prior===undefined)delete process.env.WEBHELM_SOURCE_MODE;
  else process.env.WEBHELM_SOURCE_MODE=prior;
 }
});

test('npm distribution index download verifies package identity and skips lifecycle scripts',()=>{
 const expected={schema:1,version:'3.1.0',assets:[]};
 let prefix;
 const result=downloadIndex('3.1.0',{run(cmd,args){
  assert.equal(cmd,'npm');assert.ok(args.includes('--ignore-scripts'));
  prefix=args[args.indexOf('--prefix')+1];
  const dir=path.join(prefix,'node_modules/webhelm');fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({name:'webhelm',version:'3.1.0'}));
  fs.mkdirSync(path.join(dir,'runtime'));
  fs.writeFileSync(path.join(dir,'runtime/release-index.json'),JSON.stringify(expected));
 }});
 assert.deepEqual(result,expected);assert.equal(fs.existsSync(prefix),false);
});

test('managed release takes over the known installed Skill CLI using bundled Node',()=>{
 const home=tempHome();
 try{
  const release=path.join(home,'.local/share/webhelm/rust-releases/fixture');
  const bin=path.join(release,'bin');fs.mkdirSync(bin,{recursive:true});
  fs.writeFileSync(path.join(bin,'node'),'#!/bin/sh\nprintf "BUNDLED\\n"\n',{mode:0o755});
  fs.writeFileSync(path.join(bin,'webhelm.mjs'),'');
  activateRuntime(release,{home});
  const skill=path.join(home,'.agents/skills/webhelm/bin/webhelm');
  fs.mkdirSync(path.dirname(skill),{recursive:true});fs.writeFileSync(skill,'OLD NPM LAUNCHER');
  const link=path.join(home,'.local/bin/webhelm');fs.mkdirSync(path.dirname(link),{recursive:true});fs.symlinkSync(skill,link);
  const r=migrateLegacyRuntimeCli({home});assert.equal(r.status,'migrated');
  assert.equal(fs.readFileSync(skill,'utf8'),'OLD NPM LAUNCHER');
  assert.ok(fs.readFileSync(fs.readlinkSync(link),'utf8').includes(path.join(home,'.local/share/webhelm/runtime-current/bin/node')));
  assert.equal(migrateLegacyRuntimeCli({home}).status,'current');
 }finally{fs.rmSync(home,{recursive:true,force:true});}
});
