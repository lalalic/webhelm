import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readSettings,writeSettings,writeHealagent,resolveHealagent,setupView} from '../../runtime/webhelm-settings.mjs';

test('local configuration is persistent and provider precedence is explicit',()=>{
 const root=mkdtempSync(join(tmpdir(),'wh-settings-'));
 try{
  assert.deepEqual(readSettings(root),{helpImproveActions:false,healagent:null});
  writeFileSync(join(root,'settings.json'),JSON.stringify({futureOption:true}));
  const argv=['/usr/bin/node','/path with spaces/adapter.mjs'];
  assert.deepEqual(writeHealagent(root,argv),{helpImproveActions:false,healagent:argv});
  assert.equal(writeSettings(root,true).helpImproveActions,true);
  assert.deepEqual(readSettings(root).healagent,argv);
  assert.equal(JSON.parse(readFileSync(join(root,'settings.json'),'utf8')).futureOption,true);
  assert.deepEqual(resolveHealagent(root,null,null),argv);
  assert.deepEqual(resolveHealagent(root,null,'["env"]'),['env']);
  assert.deepEqual(resolveHealagent(root,['override'],'["env"]'),['override']);
  for(const bad of ['codex exec',[],[0],undefined])assert.throws(()=>writeHealagent(root,bad));
  assert.equal(statSync(join(root,'settings.json')).mode&0o777,0o600);
  assert.equal(writeHealagent(root,null).healagent,null);
  assert.equal(resolveHealagent(root,null,null),null);
 }finally{rmSync(root,{recursive:true,force:true})}
});

test('Setup example uses device Node and absolute Codex adapter path without enabling it',()=>{
 const v=setupView({healagent:null,helpImproveActions:false});
 assert.equal(v.healagent,null);
 assert.equal(v.healagentExample[0],process.execPath);
 assert.match(v.healagentExample[1],/[/\\]skills[/\\]webhelm[/\\]scripts[/\\]healagent-codex\.mjs$/);
});

test('editable template settings preserve prompts and override precedence',()=>{
 const root=mkdtempSync(join(tmpdir(),'wh-template-settings-'));
 try{
  const cfg={template:'agent --system "{system_prompt}" "{user_prompt}"',system_prompt:'custom system',user_prompt:'custom user'};
  assert.deepEqual(writeHealagent(root,cfg).healagent,cfg);
  assert.deepEqual(resolveHealagent(root,null,null),cfg);
  assert.deepEqual(resolveHealagent(root,null,JSON.stringify(cfg)),cfg);
  assert.deepEqual(resolveHealagent(root,cfg,'["legacy"]'),cfg);
  assert.equal(setupView(readSettings(root)).healagentDisplay,cfg.template);
  assert.ok(setupView(readSettings(root)).healagentPresets.pi);
 }finally{rmSync(root,{recursive:true,force:true})}
});
