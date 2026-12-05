import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
test('Codex adapter passes the original handoff and scoped lease and extracts only JSON',()=>{
  const dir=mkdtempSync(join(tmpdir(),'webhelm-heal-codex-test-'));
  try {
    const exe=join(dir,'fake-codex');
    writeFileSync(exe,`#!/usr/bin/env node
const fs=require('fs');
const assert=require('assert/strict');
const args=process.argv.slice(2);
assert.equal(args[0],'exec');
assert(!args.some(a=>a.includes('bypass')));
assert.equal(process.env.WEBHELM_HEALAGENT_TOKEN,'lease');
assert.equal(process.env.WEBHELM_HEALAGENT_CLI,'/tmp/test-cli');
const raw=fs.readFileSync(0,'utf8');
assert(raw.includes('"session_id":"borrowed"'));
assert(raw.includes('"description":"original goal"'));
fs.writeFileSync(args[args.indexOf('-o')+1],JSON.stringify({status:'completed'}));
`,{mode:0o700});
    const script=fileURLToPath(new URL('../../skills/webhelm/scripts/healagent-codex.mjs',import.meta.url));
    const input={protocol:'webhelm.healagent.v1',session_id:'borrowed',metadata:{description:'original goal',output:{type:'object'}}};
    const env={...process.env,WEBHELM_CODEX_BIN:exe,WEBHELM_HEALAGENT_SESSION_ID:'borrowed',WEBHELM_HEALAGENT_TOKEN:'lease',WEBHELM_HEALAGENT_CLI:'/tmp/test-cli'};
    const r=spawnSync(process.execPath,[script],{encoding:'utf8',input:JSON.stringify(input),env,timeout:10000});
    assert.equal(r.status,0,r.stderr);
    assert.deepEqual(JSON.parse(r.stdout),{status:'completed'});
    const invalid=spawnSync(process.execPath,[script],{encoding:'utf8',input:JSON.stringify({...input,session_id:'other'}),env,timeout:10000});
    assert.notEqual(invalid.status,0);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
