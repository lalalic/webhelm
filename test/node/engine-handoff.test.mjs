import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sessionsPermitRestart,residentCount,readEngineHandoff,transferEngineHandoff,engineReceiptPath} from '../../runtime/core/session/engine-handoff.mjs';
import {readHandoff} from '../../runtime/core/session/handoff.mjs';
const chrome={pid:99,endpoint:'http://127.0.0.1:9222'};
const sessions=[{session_id:'same-session',workspace:'WeChat',tab_id:7,target_id:'same-target',idle_url:'http://127.0.0.1:19481/helm.html?workspace=WeChat&role=idle'}];
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-engine-handoff-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const options={runtime:root,configRoot:root,chrome,count:1};
 const source=engineReceiptPath(root,'rust');
 fs.writeFileSync(source,JSON.stringify({schema:1,chrome_pid:chrome.pid,sessions}),{mode:0o600});
 return {options,source,target:engineReceiptPath(root,'node')};
}
test('engine selector uses the same workspace restart policy as Runtime upgrade',async()=>{
 assert.equal(await sessionsPermitRestart(async()=>assert.fail(),0),true);
 assert.equal(await sessionsPermitRestart(async(req,ensure)=>{
  assert.deepEqual(req,{op:'restart-state'});assert.equal(ensure,false);
  return {restart_allowed:true,blocking_session_count:0,blocking_lease_count:0};
 },1),true);
 for(const state of [{restart_allowed:false},{restart_allowed:true,blocking_session_count:1,blocking_lease_count:0},{restart_allowed:true,blocking_session_count:0,blocking_lease_count:1}]){
  assert.equal(await sessionsPermitRestart(async()=>state,1),false);
 }
 assert.equal(await sessionsPermitRestart(async()=>{throw Error('legacy')},1),false);
 assert.equal(residentCount({handoff_sessions:1},'rust'),1);
 assert.throws(()=>residentCount({handoff_sessions:25},'rust'));
});
test('Rust committed receipt is translated to Node preserving all identities',t=>{
 const {options,source,target}=fixture(t);
 const prior=readEngineHandoff({...options,engine:'rust'});
 assert.deepEqual(transferEngineHandoff({...options,from:'rust',to:'node',expectedRaw:prior.raw}),sessions);
 assert.equal(fs.existsSync(source),false);
 assert.deepEqual(readHandoff(options.runtime,options.configRoot),{schema:1,chrome,sessions});
 assert.equal(fs.statSync(target).mode&0o077,0);
});
test('handoff rejects wrong owner, count, changed prepared bytes and existing target',t=>{
 const {options,source,target}=fixture(t);
 const original=fs.readFileSync(source,'utf8');
 for(const overrides of [{chrome:{...chrome,pid:100}},{count:2},{expectedRaw:'changed'}]){
  assert.throws(()=>transferEngineHandoff({...options,from:'rust',to:'node',...overrides}));
  assert.equal(fs.readFileSync(source,'utf8'),original);assert.equal(fs.existsSync(target),false);
 }
 fs.writeFileSync(target,'existing',{mode:0o600});
 assert.throws(()=>transferEngineHandoff({...options,from:'rust',to:'node'}),/EEXIST/);
 assert.equal(fs.readFileSync(target,'utf8'),'existing');assert.equal(fs.readFileSync(source,'utf8'),original);
});
