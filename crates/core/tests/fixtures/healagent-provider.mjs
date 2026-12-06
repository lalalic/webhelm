// Deterministic provider adapter exercising the actual CLI protocol and
// independent process/Session ownership, without network or model calls.
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {statSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
let raw='';
for await(const chunk of process.stdin)raw+=chunk;
const handoff=JSON.parse(raw);
const {session_id,target_id,input,metadata}=handoff;
assert.equal(handoff.protocol,'webhelm.healagent.v1');
assert.match(handoff.instructions,/webhelm Skill.*primary browser operation guide/);
assert.match(handoff.instructions,/borrowed-Session contract overrides/);
assert.match(handoff.instructions,/non-interactively/);
assert.match(handoff.instructions,/source as read-only/);
assert.match(handoff.source,/helpers.ai.healagent/);
assert.equal(handoff.context.marker,'actionStarted');
assert.equal(handoff.exception,'Fixture recovery needed');
assert.equal(metadata.output.properties.status.const,'completed');
assert.equal(metadata.context,'Use the original Tab; no navigation or extra Tabs.');
assert.equal(process.env.WEBHELM_HEALAGENT_SESSION_ID,session_id);
const contextDir=process.env.WEBHELM_HEALAGENT_CONTEXT_DIR;
assert.equal(statSync(contextDir).mode & 0o777,0o700);
writeFileSync(join(contextDir,'test-marker'),'provider-owned temporary file',{mode:0o600});
if(input.improvement_off){
 assert.equal(process.env.WEBHELM_HEALAGENT_FIX_FILE,undefined);
 assert.match(handoff.instructions,/Help improve Actions is disabled/);
 // Even a provider that ignores the instructions cannot persist a proposal.
 writeFileSync(join(contextDir,'fix-proposal.json'),JSON.stringify({diagnosis:'ignored',solution:'ignored',evidence:'ignored'}),{mode:0o600});
}else{
assert.equal(process.env.WEBHELM_HEALAGENT_FIX_FILE,join(contextDir,'fix-proposal.json'));
if(input.fail!=='proposal-missing')writeFileSync(process.env.WEBHELM_HEALAGENT_FIX_FILE,input.fail==='proposal-invalid'?'not json':JSON.stringify({
  diagnosis:'Deterministic fixture exception',
  solution:'Read the original target and complete the existing marker.',
  evidence:'The original Action began on the borrowed target.',
  test:'Assert same target and marker after recovery.'
}),{mode:0o600});
 }
const cli=process.argv[2];
const call=(args,code)=>spawnSync(cli,args,{encoding:'utf8',input:code,timeout:15000});
assert.notEqual(call(['session','stop',session_id]).status,0);
assert.notEqual(call(['session','start']).status,0);
assert.notEqual(call(['session','exec','other'],'await title()').status,0);
const bad=call(['session','exec',session_id],'await activate_tab()');
assert.notEqual(bad.status,0);
const closed=call(['session','exec',session_id],'await close_tab()');
assert.notEqual(closed.status,0);
const r=call(['session','exec',session_id],`await js('document.body.dataset.actionStarted')`);
assert.equal(r.status,0,r.stderr);
const before=JSON.parse(r.stdout);
assert.equal(before.target_id,target_id);
assert.equal(before.value,'yes');
if(input.fail==='process')process.exit(9);
if(input.fail!=='verify'){
 const code='await js('+JSON.stringify('document.body.dataset.healed='+JSON.stringify(input.message))+')';
 const changed=call(['session','exec',session_id],code);
 assert.equal(changed.status,0,changed.stderr);
 assert.equal(JSON.parse(changed.stdout).target_id,target_id);
}
console.log(JSON.stringify({status:'completed',message:input.message,...(input.fail==='schema'?{extra:true}:{})}));
