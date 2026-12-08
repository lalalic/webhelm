import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,mkdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {writeSettings,officialFeedbackAuthorized,officialFeedbackConsent} from '../../runtime/webhelm-settings.mjs';
import {officialFeedbackPayload,uploadOfficialFeedback,flushOfficialFeedback} from '../../runtime/core/session/official-feedback.mjs';
const record={action_origin:'official',platform:'chatgpt',action:'setup-neo',bundle_version:'a'.repeat(40),action_file:'/Users/private/file',recovery_verified:true,proposal:{diagnosis:'Save button renamed',solution:'Use accessible name',evidence:'Verified control'}};
test('only filtered official feedback with fresh consent; no raw local record',async()=>{
 const root=mkdtempSync(join(tmpdir(),'wh-feedback-'));
 try{
  writeFileSync(join(root,'settings.json'),JSON.stringify({helpImproveActions:true}));
  assert.equal(officialFeedbackAuthorized(root),false);
  let calls=0;
  const fetcher=async(url,init)=>{calls++;assert.match(url,/apps\/webhelm\/feedback$/);assert.deepEqual(JSON.parse(init.body),{component:'chatgpt.setup-neo',version:'a'.repeat(40),diagnosis:'Save button renamed',solution:'Use accessible name',evidence:'Verified control',verified:true});return new Response('{"issue":42}',{status:201})};
  assert.equal(await uploadOfficialFeedback(record,{root,fetcher}),false);
  writeSettings(root,true);
  assert.equal(officialFeedbackAuthorized(root),true);
  const opted={...record,feedback_consent:officialFeedbackConsent(root)};
  assert.equal(await uploadOfficialFeedback(opted,{root,fetcher}),42);
  assert.equal(officialFeedbackPayload({...record,action_origin:'local'}),null);
  assert.equal(officialFeedbackPayload({...record,proposal:{...record.proposal,evidence:'https://private.example/path'}}),null);
  writeSettings(root,false);
  assert.equal(await uploadOfficialFeedback(record,{root,fetcher}),false);
  assert.equal(calls,1);
 }finally{rmSync(root,{recursive:true,force:true})}
});

test('outbox retains failure, records receipt and invalidates old consent',async()=>{
 const root=mkdtempSync(join(tmpdir(),'wh-feedback-outbox-'));
 try{
  writeSettings(root,true);const consent=officialFeedbackConsent(root);
  const dir=join(root,'healagent-fixes');mkdirSync(dir);
  const file=join(dir,'1-abcd.json');writeFileSync(file,JSON.stringify({...record,feedback_consent:consent}));
  let calls=0;const fetcher=async()=>{calls++;return new Response('{}',{status:503})};
  await flushOfficialFeedback(root,{fetcher});
  assert.equal(calls,1);let saved=JSON.parse(readFileSync(file));assert.ok(saved.feedback_last_attempt);assert.equal(saved.feedback_issue,undefined);
  await flushOfficialFeedback(root,{fetcher});assert.equal(calls,1);
  saved.feedback_last_attempt=0;writeFileSync(file,JSON.stringify(saved));
  await flushOfficialFeedback(root,{fetcher:async()=>{calls++;return Response.json({issue:41},{status:201})}});
  assert.equal(JSON.parse(readFileSync(file)).feedback_issue,41);
  writeFileSync(file,JSON.stringify({...record,feedback_consent:consent}));
  writeSettings(root,false);writeSettings(root,true);
  await flushOfficialFeedback(root,{fetcher});assert.equal(calls,2);
 }finally{rmSync(root,{recursive:true,force:true})}
});
