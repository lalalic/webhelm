import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {createSessionSupervisor} from '../../runtime/core/worker/session-supervisor.mjs';
import {createWebMCPNamespace} from '../../runtime/webmcp.mjs';

function fixture(t,source){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-worker-'));
  const file=path.join(dir,'action.mjs');
  fs.writeFileSync(file,source);
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return {platform:'fixture',action:'test',config:{},resolved:{file,manifest:{actions:{test:{}}}}};
}
function session(){return {poisoned:false,closing:false,pendingEffects:0};}
function setup(t){
  const supervisor=createSessionSupervisor();
  const sessions=[];
  t.after(async()=>{for(const s of sessions)await supervisor.dispose(s);});
  const create=()=>{const s=session();sessions.push(s);return s;};
  return {supervisor,create};
}

test('isolated worker preserves Node imports, helper SDK, sync getters/events, logs and module cache',async t=>{
  const {supervisor,create}=setup(t);
  const payload=fixture(t,`
    import {basename} from 'node:path';
    let count=0;
    export async function run({helpers,config,log}){
      const first=helpers.target_id;
      const events=helpers.events();
      const value=await helpers.custom(undefined,config.file);
      await helpers.switch_tab('second');
      const tools=await helpers.webmcp.tools();
      const tool=await helpers.webmcp.example({x:1});
      log('receipt',{n:++count});
      return {pid:process.pid,count,first,last:helpers.targetId,events,value,tools,tool,base:basename(config.file)};
    }`);
  payload.config={file:'/tmp/test'};
  const s=create();let target='first';const logs=[];
  const helpers={
    events:()=>[{method:'test'}],
    custom:(a,b)=>({undefined:a===undefined,b}),
    switch_tab:async next=>{target=next;},
    webmcp:createWebMCPNamespace({list:async()=>['example'],read:async(name,input)=>({name,input})}),
    get target_id(){return target;},get targetId(){return target;},
  };
  const a=await supervisor.run(s,payload,helpers,logs,3000);
  assert.notEqual(a.pid,process.pid);
  assert.deepEqual(a,{pid:a.pid,count:1,first:'first',last:'second',events:[{method:'test'}],value:{undefined:true,b:'/tmp/test'},tools:['example'],tool:{name:'example',input:{x:1}},base:'test'});
  assert.deepEqual(logs,['receipt {"n":1}']);
  assert.equal(s.pendingEffects,0);
  const b=await supervisor.run(s,payload,helpers,[],3000);
  assert.equal(b.pid,a.pid);
  assert.equal(b.count,2);
});

test('blocking Action timeout kills only its worker; another Session continues',async t=>{
  const {supervisor,create}=setup(t);
  const blocked=create(),other=create();
  const hang=fixture(t,'export default async()=>{while(true){}}');
  const quick=fixture(t,'export default async()=>({ok:true,pid:process.pid})');
  const timed=supervisor.run(blocked,hang,{},[],350);
  const reject=assert.rejects(timed,/Platform action exceeded 350ms deadline/);
  const result=await supervisor.run(other,quick,{},[],3000);
  assert.equal(result.ok,true);
  await reject;
  assert.equal(blocked.poisoned,true);
  assert.equal(other.poisoned,false);
  assert.equal((await supervisor.run(other,quick,{},[],3000)).pid,result.pid);
});

test('worker crash revokes Session; normal Action errors do not',async t=>{
  const {supervisor,create}=setup(t);
  const crash=fixture(t,'export default async()=>process.exit(7)');
  const fail=fixture(t,'export default async()=>{throw new TypeError("fixture failure")}');
  const s=create();
  await assert.rejects(supervisor.run(s,fail,{},[],3000),{name:'TypeError',message:'fixture failure'});
  assert.equal(s.poisoned,false);
  await assert.rejects(supervisor.run(s,crash,{},[],3000),/Action worker (disconnected|exited)/);
  assert.equal(s.poisoned,true);
});

test('timeout retains unsettled Core effect accounting until actual completion',async t=>{
  const {supervisor,create}=setup(t);
  const action=fixture(t,'export default async({helpers})=>helpers.slow()');
  const s=create();
  let release,entered=false;
  const slow=()=>{entered=true;return new Promise(resolve=>{release=resolve;});};
  const timed=supervisor.run(s,action,{slow},[],500);
  await assert.rejects(timed,/Platform action exceeded/);
  assert.equal(entered,true);
  assert.equal(s.poisoned,true);
  assert.equal(s.pendingEffects,1);
  release('done');
  await sleep(20);
  assert.equal(s.pendingEffects,0);
});

test('an old Action cannot reuse retained helper capabilities in a later run',async t=>{
  const {supervisor,create}=setup(t);
  const action=fixture(t,`
    let retained;
    export default async({helpers,config})=>{
      if(config.save){retained=helpers.js;return true;}
      try{await retained('old');return false;}catch(error){return error.message;}
    }`);
  const s=create();const calls=[];
  const helpers={js:async value=>{calls.push(value);return value;}};
  assert.equal(await supervisor.run(s,{...action,config:{save:true}},helpers,[],3000),true);
  assert.match(await supervisor.run(s,action,helpers,[],3000),/capability expired/);
  assert.deepEqual(calls,[]);
});

test('Session Worker SDK exposes design_mode.enter/exit/status as Session-scoped helper namespace',async t=>{
 const {supervisor,create}=setup(t);
 const action=fixture(t,
   'export default async({helpers})=>({enter:await helpers.design_mode.enter(),status:await helpers.design_mode.status(),exit:await helpers.design_mode.exit()})');
 const session=create(),calls=[];
 const helpers={
   'design_mode.enter':async()=>{calls.push('enter');return {active:true,session_id:'owned'};},
   'design_mode.status':async()=>{calls.push('status');return {active:true};},
   'design_mode.exit':async()=>{calls.push('exit');return {restored:true};},
 };
 const result=await supervisor.run(session,action,helpers,[],3000);
 assert.deepEqual(calls,['enter','status','exit']);
 assert.deepEqual(result,{enter:{active:true,session_id:'owned'},status:{active:true},exit:{restored:true}});
 assert.equal(session.pendingEffects,0);
});
