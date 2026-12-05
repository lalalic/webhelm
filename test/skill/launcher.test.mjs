import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, mkdirSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const launcher = resolve(import.meta.dirname, '../../skills/webhelm/bin/webhelm');

test('installed Skill launcher invokes standalone setup, never npm',()=>{
 const dir=mkdtempSync(join(tmpdir(),'webhelm-launcher-test-'));
 try{
  const skill=join(dir,'agents/skills/webhelm');
  mkdirSync(join(skill,'bin'),{recursive:true});copyFileSync(launcher,join(skill,'bin/webhelm'));
  const node=join(dir,'node');writeFileSync(node,'#!/bin/sh\nprintf "%s\\n" "$@"\n',{mode:0o755});
  const env={...process.env,HOME:dir,WEBHELM_SOURCE_MODE:'0',PATH:`${dir}:${process.env.PATH}`};
  const child=spawnSync('sh',[join(skill,'bin/webhelm'),'setup'],{encoding:'utf8',env});
  assert.equal(child.status,0,child.stderr);assert.match(child.stdout,/scripts\/setup\.mjs/);
  const absent=spawnSync('sh',[join(skill,'bin/webhelm'),'capacity'],{encoding:'utf8',env});
  assert.equal(absent.status,4);assert.match(absent.stderr,/Core is not installed/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('repo-linked Skill launcher runs source directly with source mode enabled',()=>{
  const dir=mkdtempSync(join(tmpdir(),'webhelm-repo-launcher-'));
  try {
    const node=join(dir,'node');
    writeFileSync(node,'#!/bin/sh\nprintf "MODE=%s\\n" "$WEBHELM_SOURCE_MODE"\nprintf "%s\\n" "$@"\n');
    chmodSync(node,0o755);
    const child=spawnSync('sh',[launcher,'capacity'],{
      encoding:'utf8',env:{...process.env,WEBHELM_SOURCE_MODE:"1",PATH:`${dir}:${process.env.PATH}`},
    });
    assert.equal(child.status,0,child.stderr);
    assert.equal(child.stdout.trim().split('\n')[0],'MODE=1');
    assert.match(child.stdout,/bin\/webhelm\.mjs/);
    assert.match(child.stdout,/capacity/);
  }finally{rmSync(dir,{recursive:true,force:true});}
});


test('installed Skill launcher uses staged control CLI whenever an engine selection exists',()=>{
  const dir=mkdtempSync(join(tmpdir(),'webhelm-selected-launcher-'));
  try{
    const skill=join(dir,'agents/skills/webhelm');
    const bin=join(skill,'bin/webhelm');
    mkdirSync(join(skill,'bin'),{recursive:true});copyFileSync(launcher,bin);
    const config=join(dir,'.config/webhelm');
    mkdirSync(config,{recursive:true});
    writeFileSync(join(config,'engine-selection.json'),'{}');
    const env={...process.env,HOME:dir,PATH:`${dir}:${process.env.PATH}`};
    writeFileSync(join(dir,'npm'),'#!/bin/sh\nexit 99\n',{mode:0o755});
    const missing=spawnSync('sh',[bin,'status'],{encoding:'utf8',env});
    assert.equal(missing.status,1);
    assert.match(missing.stderr,/staged control CLI is missing/);
    const staged=join(dir,'.local/share/webhelm/runtime-current/bin');
    mkdirSync(staged,{recursive:true});
    writeFileSync(join(staged,'webhelm.mjs'),'console.log("STAGED_CONTROL_CLI")');
    writeFileSync(join(staged,'node'),'#!/bin/sh\nexec '+JSON.stringify(process.execPath)+' "$@"\n',{mode:0o755});
    const selected=spawnSync('sh',[bin,'status'],{encoding:'utf8',env});
    assert.equal(selected.status,0,selected.stderr);
    assert.equal(selected.stdout.trim(),'STAGED_CONTROL_CLI');
  }finally{rmSync(dir,{recursive:true,force:true});}
});
