// Shared deterministic provider. Uses the supplied real CLI, not a test-only
// helper path. Pause mid-handoff so the external caller can inspect ownership.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
const p=JSON.parse(fs.readFileSync(0,'utf8'));
assert.equal(p.protocol,'webhelm.healagent.v1');
assert.equal(p.session_id,process.env.WEBHELM_HEALAGENT_SESSION_ID);
const call=(args,code)=>spawnSync(p.cli,args,{input:code,encoding:'utf8',timeout:15000});
for(const args of [['session','stop',p.session_id],['session','start'],['session','exec','other']]){
 assert.notEqual(call(args,'await title()').status,0);
}
const read=call(['session','exec',p.session_id],"await js('document.body.dataset.actionStarted')");
assert.equal(read.status,0,read.stderr+read.stdout);
const receipt=JSON.parse(read.stdout);
assert.equal(receipt.target_id,p.target_id);
assert.equal(receipt.value,'yes');
fs.writeFileSync(p.input.provider_ready,JSON.stringify({session_id:p.session_id,target_id:p.target_id}));
const deadline=Date.now()+15000;
while(!fs.existsSync(p.input.provider_release)){if(Date.now()>deadline)throw Error('Missing test release');await sleep(50);}
if(!p.input.reject_verify){
 const code='await js('+JSON.stringify('document.body.dataset.healed='+JSON.stringify(p.input.message))+')';
 const changed=call(['session','exec',p.session_id],code);
 assert.equal(changed.status,0,changed.stderr+changed.stdout);
 assert.equal(JSON.parse(changed.stdout).target_id,p.target_id);
}
console.log(JSON.stringify({status:'completed',message:p.input.message}));
