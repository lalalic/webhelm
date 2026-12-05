import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,readFileSync,existsSync} from 'node:fs';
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
assert.deepEqual(args.slice(0,3),['--ask-for-approval','never','exec']);
assert(!args.some(a=>a.includes('bypass')));
assert.equal(process.env.WEBHELM_HEALAGENT_TOKEN,process.env.EXPECTED_TEST_TOKEN);
assert.equal(process.env.WEBHELM_HEALAGENT_CLI,'/tmp/test-cli');
const raw=fs.readFileSync(0,'utf8');
const prompt=JSON.parse(raw.slice(raw.indexOf('{'),raw.lastIndexOf('}')+1));
assert.equal(prompt.session_id,'borrowed');
assert.equal(prompt.goal,'original goal');
assert.equal(prompt.output.type,'object');
assert(raw.includes('borrowed Session contract overrides'));
assert(raw.includes('Read the following reference files as needed'));
assert.equal(prompt.fix_proposal_path,process.env.WEBHELM_HEALAGENT_FIX_FILE);
fs.writeFileSync(prompt.fix_proposal_path,JSON.stringify({diagnosis:'fixture',solution:'repair',evidence:'observed'}));
assert(!raw.includes('WebMCP'));
assert(!raw.includes('ORIGINAL_SOURCE_MARKER'));
assert(!raw.includes('PRIVATE_LOG_MARKER'));
assert(!raw.includes('WEBHELM_HEALAGENT_TOKEN=lease'));
assert(fs.readFileSync(prompt.skill_path,'utf8').includes('WebMCP'));
assert(fs.readFileSync(prompt.reference_path,'utf8').includes('borrowed Session'));
const handoff=JSON.parse(fs.readFileSync(prompt.handoff_path,'utf8'));
assert.equal(handoff.metadata.description,'original goal');
assert.equal(handoff.logs[0],'PRIVATE_LOG_MARKER');
assert.equal(fs.readFileSync(prompt.action_source_path,'utf8'),'// ORIGINAL_SOURCE_MARKER');
for(const file of [prompt.handoff_path,prompt.action_source_path])assert.equal(fs.statSync(file).mode & 0o777,0o600);
fs.writeFileSync(process.env.HEALAGENT_TEST_PATH,JSON.stringify([prompt.handoff_path,prompt.action_source_path]));
fs.writeFileSync(args[args.indexOf('-o')+1],JSON.stringify({status:'completed'}));
`,{mode:0o700});
    const script=fileURLToPath(new URL('../../skills/webhelm/scripts/healagent-codex.mjs',import.meta.url));
    const input={protocol:'webhelm.healagent.v1',session_id:'borrowed',metadata:{description:'original goal',output:{type:'object'}},source:'// ORIGINAL_SOURCE_MARKER',logs:['PRIVATE_LOG_MARKER']};
    const env={...process.env,WEBHELM_HEALAGENT_CONTEXT_DIR:'',WEBHELM_HEALAGENT_FIX_FILE:join(dir,'fix-proposal.json'),HEALAGENT_TEST_PATH:join(dir,'paths.json'),WEBHELM_CODEX_BIN:exe,WEBHELM_HEALAGENT_SESSION_ID:'borrowed',WEBHELM_HEALAGENT_TOKEN:'lease',EXPECTED_TEST_TOKEN:'lease',WEBHELM_HEALAGENT_CLI:'/tmp/test-cli'};
    const r=spawnSync(process.execPath,[script],{encoding:'utf8',input:JSON.stringify(input),env,timeout:10000});
    assert.equal(r.status,0,r.stderr);
    assert.deepEqual(JSON.parse(r.stdout),{status:'completed'});
    for(const file of JSON.parse(readFileSync(join(dir,'paths.json'),'utf8')))assert.equal(existsSync(file),false);
    assert.equal(JSON.parse(readFileSync(env.WEBHELM_HEALAGENT_FIX_FILE,'utf8')).solution,'repair');
    const context=mkdtempSync(join(dir,'runtime-owned-'));
    const delegated=spawnSync(process.execPath,[script],{encoding:'utf8',input:JSON.stringify(input),env:{...env,WEBHELM_HEALAGENT_CONTEXT_DIR:context,WEBHELM_HEALAGENT_FIX_FILE:join(context,'fix-proposal.json')},timeout:10000});
    assert.equal(delegated.status,0,delegated.stderr);
    assert.equal(JSON.parse(readFileSync(join(context,'fix-proposal.json'),'utf8')).solution,'repair');
    assert(existsSync(join(context,'handoff.json')),'Runtime owns cleanup');
    const noTokenEnv={...env};
    delete noTokenEnv.WEBHELM_HEALAGENT_TOKEN;
    delete noTokenEnv.EXPECTED_TEST_TOKEN;
    const noToken=spawnSync(process.execPath,[script],{encoding:'utf8',input:JSON.stringify(input),env:noTokenEnv,timeout:10000});
    assert.equal(noToken.status,0,noToken.stderr);
    assert.deepEqual(JSON.parse(noToken.stdout),{status:'completed'});
    const invalid=spawnSync(process.execPath,[script],{encoding:'utf8',input:JSON.stringify({...input,session_id:'other'}),env,timeout:10000});
    assert.notEqual(invalid.status,0);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('HealAgent help and installed reference document the same non-interactive protocol',async()=>{
  const {platformHelp}=await import('../../runtime/cli-platform-help.mjs');
  const {readFile}=await import('node:fs/promises');
  const read=relative=>readFile(new URL(relative,import.meta.url),'utf8');
  const reference=await read('../../skills/webhelm/references/healagent.md');
  const help=platformHelp['platform run'];
  for(const fragment of ['non-interactive','webhelm.healagent.v1','session_id','target_id','metadata.output','stderr','150s','webhelm Skill']){
    assert.ok(help.includes(fragment),fragment);
  }
  const examples=[...reference.matchAll(/```json\n([\s\S]+?)\n```/g)].map(m=>JSON.parse(m[1]));
  assert.equal(examples.length,3);
  const [handoff,result,proposal]=examples;
  for(const key of ["diagnosis","solution","evidence","test"])assert.equal(typeof proposal[key],"string");
  assert.equal(handoff.protocol,'webhelm.healagent.v1');
  for(const field of ['cli','instructions','platform','action','session_id','target_id','metadata','input','source','exception','context','logs']){
    assert.ok(Object.hasOwn(handoff,field),field);
  }
  const {validateOutputSchema,validateOutput}=await import('../../runtime/action-output.mjs');
  validateOutputSchema(handoff.metadata.output);
  validateOutput(handoff.metadata.output,result);
});
