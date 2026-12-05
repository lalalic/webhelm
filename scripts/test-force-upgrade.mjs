// Explicitly destructive force path against disposable, headless managed Chrome.
// Never targets an existing user profile or the live Runtime.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
const [oldRelease,oldHash,newRelease,newHash]=process.argv.slice(2);
assert.ok(oldRelease&&oldHash&&newRelease&&newHash);
const home=await fs.realpath(await fs.mkdtemp('/tmp/wh-force-'));
for(const key of Object.keys(process.env))if(key.startsWith('WEBHELM_')||key==='BU_CDP_URL')delete process.env[key];
process.env.HOME=home;
process.env.WEBHELM_STATS_DISABLED='1';
process.env.WEBHELM_MANAGED_HEADLESS='1';
const runtime=path.join(home,'.config/webhelm/runtime');
await fs.mkdir(runtime,{recursive:true,mode:0o700});
await fs.cp(fileURLToPath(new URL('../crates/core/tests/fixtures/policy-platforms',import.meta.url)),
 path.join(home,'.local/webhelm/platforms'),{recursive:true});
const {request}=await import('../runtime/core/ipc/client.mjs');
const {candidate,installSelected,switchEngine,selection,extensionSelection}=await import('../runtime/engine-selection.mjs');
const call=(op,args={})=>request({op,...args},false);
async function waitAbsent(){
 for(let i=0;i<240;i++){
  try{await fs.stat(path.join(runtime,'session-node.lock'))}catch(error){
   if(error.code==='ENOENT')return;
  }
  await sleep(250);
 }
 throw Error('Forced fixture daemon did not relinquish IPC ownership');
}
let passed=false;
try{
 const old=await candidate(oldRelease,oldHash),next=await candidate(newRelease,newHash);
 await installSelected(old,request);
 const before=await call('ping');
 const session=await call('start',{workspace:'WebHelm',url:'data:text/html,<title>Force fixture</title>'});
 const state=await call('restart-state');
 assert.equal(state.restart_allowed,false);
 await assert.rejects(switchEngine(next,{request,nodeEntry:null}),/Active Sessions/);
 assert.equal((await call('list')).session_count,1);
 const upgraded=await switchEngine(next,{request,nodeEntry:null,force:true});
 assert.equal(upgraded.changed,true,JSON.stringify(upgraded));
 assert.equal(upgraded.extension_updated,false);
 const after=await call('ping');
 assert.equal(after.version,next.version);
 assert.equal(after.managed_chrome.pid,before.managed_chrome.pid);
 assert.equal(selection().release,next.release);
 assert.equal(extensionSelection().release,old.release);
 assert.equal((await call('list')).session_count,0,
  'Force deliberately terminates old Sessions; this is not a silent Session handoff');
 console.log('FORCE_LEGACY_RUST_PASS',JSON.stringify({
  old:old.version,new:next.version,chrome:after.managed_chrome.pid,
  oldSession:session.session_id,sessionStopped:true,extensionUnchanged:true,
 }));
 passed=true;
}finally{
 try{
  const ping=await call('ping');
  await call('stop-all');
  let prepared=false;
  for(let i=0;i<30;i++){
   const p=await call('upgrade-prepare');
   if(p.ready){prepared=true;break}
   await sleep(100);
  }
  if(prepared)await call('upgrade-commit');
  await waitAbsent();
  console.log('FORCE_FIXTURE_STOPPED',ping.pid);
 }catch(error){console.error('Fixture cleanup:',error.message)}
 if(!passed)console.error('Fixture evidence retained:',home);
}
