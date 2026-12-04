import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

export async function runPublicScenario({RUNTIME_VERSION, env, first, request, testedRuntime}) {
    const cli=async(...args)=>{const {execFile}=await import('node:child_process');const {promisify}=await import('node:util');return (await promisify(execFile)(process.execPath,[path.join(testedRuntime,'bin/webhelm.mjs'),...args],{env,timeout:30000})).stdout.trim()};
    assert.equal(await cli('--version'),RUNTIME_VERSION);
    assert.match(await cli('pack','install','--help'),/exact public GitHub commit/);
    await request({op:'stop',session_id:first.session_id});
    const {listRegistryCatalog}=await import('../../runtime/registry-packs.mjs');
    const {packs}=await listRegistryCatalog({root:env.WEBHELM_PACKS_HOME});
    const pack=packs.find(p=>p.slug==='webhelm-actions');assert.ok(pack);
    const installed=JSON.parse(await cli('pack','install','--all'));
    assert.equal(installed.slug,pack.slug);assert.equal(installed.platforms,pack.platforms.length);
    assert.equal(JSON.parse(await cli('pack','install','--all')).alreadyInstalled,true);
    assert.match(await cli('platform','list'),/youtube/);
    assert.equal(fs.existsSync(path.join(env.WEBHELM_ACTIONS_HOME,'.git')),false);
    const result=JSON.parse(await cli('platform','run','youtube','inspect','--auto-session','--url','https://studio.youtube.com/'));
    assert.equal(result.result.ok,true);assert.ok(result.result.value.status);
    assert.equal((await request({op:'list'})).sessions.length,0);
    console.log('PUBLIC USER PASS: exact public GitHub commit, no GitHub login, real read-only browser Action, automatic Session release');
  }
