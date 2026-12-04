import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

export async function runWorkerScenario({first,mockPlatform,request}){
  fs.writeFileSync(path.join(mockPlatform,'manifest.yaml'),`platform: e2e-platform
actions:
  probe: actions/probe.mjs
  hang: actions/hang.mjs
  crash: actions/crash.mjs
`);
  fs.writeFileSync(path.join(mockPlatform,'actions','probe.mjs'),`
    import {basename} from 'node:path';
    let count=0;
    export async function run({helpers,log}){
      const page=await helpers.page_info();
      const result={pid:process.pid,count:++count,target:helpers.target_id,page,
        node:basename('/tmp/native'),events:Array.isArray(helpers.events()),
        diagnostic:!!(await helpers.layout_diagnostics()).cssLayoutViewport,
        policy:await helpers.policy_test()};
      log(result);
      return result;
    }`);
  fs.writeFileSync(path.join(mockPlatform,'actions','hang.mjs'),'export default async()=>{while(true){}}');
  fs.writeFileSync(path.join(mockPlatform,'actions','crash.mjs'),'export default async()=>process.exit(7)');
  const daemon=(await request({op:'ping'})).pid;
  const run=(s,action)=>request({op:'platform-run',platform:'e2e-platform',action,session_id:s.session_id,config:{}});
  const exec=(s,code)=>request({op:'exec',session_id:s.session_id,code});
  const stop=s=>request({op:'stop',session_id:s.session_id});
  const dead=pid=>{try{process.kill(pid,0);return false;}catch(e){if(e.code==='ESRCH')return true;throw e;}};
  const second=await request({op:'start',url:'data:text/html,<title>worker two</title>'});
  const nav=await exec(first,'await goto_url("data:text/html,<title>worker one</title>");\nlet counter = 40;');
  assert.equal(nav.ok,true,JSON.stringify(nav));
  const one=await run(first,'probe'),two=await run(second,'probe');
  assert.equal(one.result.ok,true,JSON.stringify(one));
  assert.equal(two.result.ok,true,JSON.stringify(two));
  const a=one.result.value,b=two.result.value;
  assert.notEqual(a.pid,daemon);assert.notEqual(b.pid,daemon);assert.notEqual(a.pid,b.pid);
  assert.equal(a.page.title,'worker one');assert.equal(b.page.title,'worker two');
  assert.equal(a.target,first.target_id);assert.equal(b.target,second.target_id);
  assert.equal(a.node,'native');assert.equal(a.events,true);assert.equal(a.diagnostic,true);assert.equal(a.policy,true);
  assert.deepEqual(JSON.parse(one.result.stdout),a);
  const vm=await exec(first,'console.warn("stderr proof");\nconsole.log("stdout proof");\ncounter + 2');
  assert.equal(vm.value,42);assert.equal(vm.stdout,'stdout proof');assert.equal(vm.stderr,'stderr proof');
  const repeat=await run(first,'probe');assert.equal(repeat.result.value.pid,a.pid);assert.equal(repeat.result.value.count,2);
  console.log('WORKER IPC PASS: distinct PIDs, shared per-Session worker, persistent VM, native imports, real page helpers, logs and receipt');

  const hanging=run(first,'hang');
  await sleep(200);
  assert.equal((await request({op:'ping'})).pid,daemon);
  const concurrent=await run(second,'probe');
  assert.equal(concurrent.result.ok,true);assert.equal(concurrent.result.value.pid,b.pid);
  const failed=await hanging;
  assert.equal(failed.result.ok,false);assert.match(failed.result.error,/Platform action exceeded/);
  assert.equal((await stop(first)).returned_to_idle,true);assert.equal(dead(a.pid),true);
  console.log('WORKER TIMEOUT PASS: blocking Action killed, daemon and other Session survive, lease released after worker exit');

  const bad=await run(second,'crash');
  assert.equal(bad.result.ok,false);assert.match(bad.result.error,/Action worker (disconnected|exited)/);
  assert.equal((await stop(second)).returned_to_idle,true);assert.equal(dead(b.pid),true);
  const third=await request({op:'start',url:'data:text/html,<title>worker three</title>'});
  const probe=await run(third,'probe');assert.equal(probe.result.ok,true);
  const c=probe.result.value.pid;
  await assert.rejects(exec(third,'await sleep(5);\nwhile(true){}'),/Session exec exceeded|Script execution timed out/);
  assert.equal((await stop(third)).returned_to_idle,true);assert.equal(dead(c),true);
  assert.equal((await request({op:'list'})).session_count,0);
  console.log('WORKER RECOVERY PASS: Action crash and async VM CPU loop recover without restarting Core; all worker PIDs exited');
}
