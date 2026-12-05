// Run the real scheduler against already-registered unpaused sites.
// No registration edits, no resume, no external content submissions.
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {request} from '../runtime/core/ipc/client.mjs';
import {resolveSiteHeartbeat} from '../runtime/site-keepalive.mjs';
import {resolveAutomaticAction} from '../runtime/platforms.mjs';

assert.equal(process.env.WEBHELM_RUST_ONLY,'1');
assert.equal(process.env.WEBHELM_MVP_ALLOW_SEND,'0');
assert.equal((await request({op:'ping'})).implementation,'rust-development');
const call=(op,args={})=>request({op,...args});
const before=await call('live-test-site-list');
const checks=[];
for(const site of before){
 const plan=resolveSiteHeartbeat(site);
 if(!plan||site.paused){checks.push({id:site.id,status:'SKIP',reason:site.paused?'paused':'unsupported'});continue;}
 const action=resolveAutomaticAction(plan.platform,plan.action,{root:process.env.WEBHELM_PLATFORM_DIR});
 if(action.credits!==0){checks.push({id:site.id,status:'SKIP',reason:'paid'});continue;}
 const tick=await call('live-test-keepalive-tick',{site_id:site.id});
 const after=(await call('live-test-site-list')).find(s=>s.id===site.id);
 assert.equal(tick.id,site.id);
 assert.ok(['alive','failed'].includes(tick.status));
 assert.equal(after.revision,site.revision);
 assert.equal(after.status,tick.status);
 assert.equal(after.platform,plan.platform);
 assert.ok(after.checkedAt>0&&after.checkedAt>=(site.checkedAt||0));
 assert.equal(after.paused,tick.status==='failed');
 const again=await call('live-test-site-list');
 assert.equal(again.find(s=>s.id===site.id).checkedAt,after.checkedAt);
 const result={id:site.id,status:'PASS',report:{status:after.status,reason:after.reason||null,title:after.title||null,checkedAt:after.checkedAt,paused:after.paused,platform:after.platform}};
 checks.push(result);
 console.log(JSON.stringify({keepalive:result}));
}
assert.equal((await call('list')).session_count,0);
const final=await call('live-test-site-list');
assert.deepEqual(final.map(s=>[s.id,s.revision]),before.map(s=>[s.id,s.revision]));
const report={checked:checks.filter(s=>s.status==='PASS').length,checks,registrations_unchanged:true,sessions:0};
await writeFile(join(process.env.WEBHELM_MVP_EVIDENCE_DIR,'keepalive-live.json'),JSON.stringify(report,null,2),{mode:0o600});
console.log(JSON.stringify(report));
if(!report.checked)throw Error('No registered unpaused supported site available; live scheduling unverified');
