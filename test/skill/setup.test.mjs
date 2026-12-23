import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {setup} from '../../skills/webhelm/scripts/setup.mjs';

const skill=path.resolve(import.meta.dirname,'../../skills/webhelm');
function fixture(t){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'wh-skill-setup-test-'));
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const stable=path.join(home,'.local/share/webhelm/runtime-current/bin/webhelm.mjs');
 const installed=path.join(home,'.agents/skills/webhelm');
 fs.mkdirSync(path.dirname(installed),{recursive:true});
 fs.cpSync(skill,installed,{recursive:true});
 return {home,stable,installed};
}
test('standalone Skill installs an owned CLI and dispatches only explicit setup',t=>{
 const {home,installed}=fixture(t),bin=path.join(home,'fake-bin');
 fs.mkdirSync(bin);
 fs.writeFileSync(path.join(bin,'npm'),'#!/bin/sh\nexit 41\n',{mode:0o755});
 const env={...process.env,HOME:home,PATH:bin+':'+process.env.PATH};
 const register=spawnSync('sh',[path.join(installed,'scripts/install-global-cli.sh')],{env,encoding:'utf8'});
 assert.equal(register.status,0,register.stderr);
 const cli=path.join(home,'.local/bin/webhelm');
 assert.equal(fs.realpathSync(cli),fs.realpathSync(path.join(installed,'bin/webhelm')));
 const missing=spawnSync(cli,['status'],{env,encoding:'utf8'});
 assert.equal(missing.status,1);
 assert.match(missing.stderr,/Run webhelm setup/);
 const first=spawnSync(cli,['setup'],{env,encoding:'utf8'});
 assert.notEqual(first.status,0);
 assert.match(first.stderr,/npm install/);
 assert.equal(fs.existsSync(path.join(home,'.config/webhelm/skill-setup.lock')),false);
});
test('first setup installs the official npm runtime without lifecycle scripts and runs staged setup once',t=>{
 const {home,stable}=fixture(t),calls=[];
 let checkout;
 const execute=(command,args,options)=>{
  calls.push({command,args,options});
  assert.equal(options.env.HOME,home);
  assert.equal(options.env.WEBHELM_SOURCE_MODE,'0');
  if(command==='npm'){
   const prefix=args[2];
   assert.deepEqual(args,['install','--prefix',prefix,'--no-save','--omit=dev','--ignore-scripts',
    '--no-audit','--no-fund','--package-lock=false','--registry=https://registry.npmjs.org',
    '--cache='+path.join(prefix,'cache'),'--prefer-online','webhelm@latest']);
   checkout=path.join(prefix,'node_modules/webhelm');
   fs.mkdirSync(checkout,{recursive:true});
   fs.writeFileSync(path.join(checkout,'package.json'),JSON.stringify({name:'webhelm',webhelmEngine:'node',version:'3.0.43'}));
  }else{
   assert.equal(command,process.execPath);
   assert.deepEqual(args,[calls.length===2?path.join(checkout,'bin/webhelm.mjs'):stable,'setup']);
   fs.mkdirSync(path.dirname(stable),{recursive:true});
   fs.writeFileSync(stable,'');
  }
 };
 setup({home,execute});
 assert.equal(calls.length,2);
 assert.equal(fs.existsSync(checkout),false);
 setup({home,execute});
 assert.equal(calls.length,3);
});
test('unresolved engine state and foreign package fail closed',t=>{
 const {home}=fixture(t),config=path.join(home,'.config/webhelm');
 fs.mkdirSync(config,{recursive:true});
 const lock=path.join(config,'engine-switch.lock');
 fs.writeFileSync(lock,'{}');
 assert.throws(()=>setup({home,execute(){assert.fail('must not execute')}}),/unresolved/);
 fs.unlinkSync(lock);
 fs.writeFileSync(path.join(config,'engine-selection.json'),'{}');
 assert.throws(()=>setup({home,execute(){assert.fail('must not execute')}}),/incomplete/);
 fs.unlinkSync(path.join(config,'engine-selection.json'));
 let checkout;
 assert.throws(()=>setup({home,execute(command,args){
  assert.equal(command,'npm');checkout=path.join(args[2],'node_modules/webhelm');fs.mkdirSync(checkout,{recursive:true});
  fs.writeFileSync(path.join(checkout,'package.json'),JSON.stringify({name:'webhelm',webhelmEngine:'rust'}));
 }}),/Expected official Node.js Runtime/);
 assert.equal(fs.existsSync(checkout),false);
});
