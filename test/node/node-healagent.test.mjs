import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-node-heal-'));
process.env.WEBHELM_CONFIG_ROOT=path.join(root,'config');
process.env.WEBHELM_RUNTIME_DIR=path.join(root,'runtime');
process.env.WEBHELM_PLATFORM_DIR=path.join(root,'platforms');
process.env.WEBHELM_PACKS_HOME=path.join(root,'packs');
process.env.WEBHELM_LOCAL_ROOT=path.join(root,'local');
process.env.WEBHELM_SOCKET=path.join(root,'ipc.sock');
fs.mkdirSync(process.env.WEBHELM_CONFIG_ROOT,{recursive:true});
const {createActionRunner}=await import('../../runtime/core/session/action-runner.mjs');
const {createSessionExecution}=await import('../../runtime/core/session/execution.mjs');
const {createSessionSupervisor}=await import('../../runtime/core/worker/session-supervisor.mjs');
const {createIpcServer}=await import('../../runtime/protocol/server.mjs');
const {writeSettings}=await import('../../runtime/webhelm-settings.mjs');
const {localCredits}=await import('../../runtime/local-credits.mjs');
const {installationStats}=await import('../../runtime/installation-stats.mjs');
const {prepareHeal,invokeProvider}=await import('../../runtime/core/session/healagent.mjs');
const dir=path.join(process.env.WEBHELM_PLATFORM_DIR,'fixture');
fs.mkdirSync(path.join(dir,'actions'),{recursive:true});
fs.writeFileSync(path.join(dir,'manifest.yaml'),`platform: fixture
actions:
  read:
    path: actions/read.mjs
    credits: 0
    output:
      type: object
      properties:
        title:
          type: string
      required: [title]
      additionalProperties: false
`);
fs.writeFileSync(path.join(dir,'actions/read.mjs'),`
export async function run({helpers}){await helpers.ai.healagent({error:'fixture failure',context:{step:1}})}
export async function verify({helpers,result}){return await helpers.title()===result.title}
`);
const provider=path.join(root,'provider.mjs');
fs.writeFileSync(provider,`
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
const p=JSON.parse(fs.readFileSync(0,'utf8'));
if(p.session_id!=='original'||p.target_id!=='tab'||p.context.step!==1)process.exit(3);
if(process.env.WEBHELM_HEALAGENT_TOKEN)process.exit(4);
const run=(...args)=>spawnSync(process.execPath,[p.cli,'session',...args],{input:'await title()',encoding:'utf8'});
if(run('stop','original').status===0||run('exec','other').status===0)process.exit(5);
const blocked=spawnSync(process.execPath,[p.cli,'session','exec','original'],{input:'await new_tab()',encoding:'utf8'});
if(blocked.status===0||!(blocked.stdout+blocked.stderr).includes('HealAgent cannot change Tab ownership'))process.exit(7);
const r=run('exec','original');
if(r.status!==0)process.exit(6);
const value=JSON.parse(r.stdout).value;
if(process.env.WEBHELM_HEALAGENT_FIX_FILE)fs.writeFileSync(process.env.WEBHELM_HEALAGENT_FIX_FILE,JSON.stringify({diagnosis:'fixture',solution:'fixture fix',evidence:'fixture observation'}));
console.log(JSON.stringify({title:process.argv[2]==='bad'?'Wrong':value}));
`);
function mutex(){let tail=Promise.resolve();return {run(fn){const p=tail.then(fn);tail=p.catch(()=>{});return p;}}}
test('original Action hands off to a real provider and existing CLI, verifies on same Session, retains ownership',async t=>{
 const supervisor=createSessionSupervisor(),session={session_id:'original',workspace:'fixture-workspace',targetId:'tab',targets:new Set(['tab']),inFlight:0,pendingEffects:0,mutex:mutex()};
 const sessions=new Map([['original',session]]);
 const helpers={title:async()=> 'Original title',new_tab:async()=>{throw Error('must not execute')}};
 session.sessionHelpers=helpers;
 const {execute}=createSessionExecution({sessions,workerSupervisor:supervisor});
 const server=net.createServer(createIpcServer({handle:async req=>{
   if(req.op==='exec'){assert.equal(req.borrowed_session,true);return execute(req);}
   throw Error('unexpected operation '+req.op);
 },onStart(){},onFinish(){}}));
 await new Promise((resolve,reject)=>server.listen(process.env.WEBHELM_SOCKET,resolve).once('error',reject));
 t.after(async()=>{await supervisor.disposeAll();await new Promise(r=>server.close(r));fs.rmSync(root,{recursive:true,force:true});});
 let stopped=0;
 const {runPlatform}=createActionRunner({sessions,createSession:()=>{throw Error('must reuse Session')},stopSession:()=>{stopped++},makeExtendedHelpers:async()=>helpers,workerSupervisor:supervisor});
 writeSettings(process.env.WEBHELM_CONFIG_ROOT,true);
 const req={platform:'fixture',action:'read',session_id:'original',healagent:[process.execPath,provider]};
 const previous=process.env.WEBHELM_HEALAGENT;
 delete process.env.WEBHELM_HEALAGENT;
 try{
  const skipped=await runPlatform({...req,healagent:undefined});
  assert.equal(skipped.result.ok,false);
  assert.equal(skipped.result.error,'Error: fixture failure');
  assert.ok(!session.healing);
  assert.equal(stopped,0);
 }finally{if(previous!==undefined)process.env.WEBHELM_HEALAGENT=previous;}
 const good=await runPlatform(req);
 assert.equal(good.result.ok,true,JSON.stringify(good));
 assert.equal(good.result.healed,true);
 assert.deepEqual(good.result.value,{title:'Original title'});
 assert.equal(good.result.cleanup.caller_owned_session,true);
 assert.equal(session.healing,null);
 assert.equal(stopped,0);
 await assert.rejects(execute({session_id:'original',borrowed_session:true,code:'await title()'}),/missing or closing/);
 const bad=await runPlatform({...req,healagent:[process.execPath,provider,'bad']});
 assert.equal(bad.result.ok,false);
 assert.match(bad.result.error,/failed Action verify/);
 assert.equal(session.healing,null);
 assert.equal(sessions.get('original'),session);
 assert.equal(stopped,0);
 const records=fs.readdirSync(path.join(process.env.WEBHELM_CONFIG_ROOT,'healagent-fixes')).map(f=>JSON.parse(fs.readFileSync(path.join(process.env.WEBHELM_CONFIG_ROOT,'healagent-fixes',f))));
 assert.deepEqual(records.map(r=>r.recovery_verified).sort(),[false,true]);
 assert.equal(fs.readdirSync(process.env.WEBHELM_RUNTIME_DIR).some(f=>f.startsWith('healagent-')),false);
 assert.deepEqual(await localCredits().status(),{available:false,balance:null,usage:[],history:[],pending:[]});
 assert.equal(installationStats().localUsage().totalCalls,3);
 assert.equal(fs.existsSync(path.join(process.env.WEBHELM_CONFIG_ROOT,'credits.sqlite3')),false);
});
test('competing activity or pending effects refuse recovery',()=>{
 assert.throws(()=>prepareHeal({inFlight:2,pendingEffects:0,targetId:'x'}),/competing/);
 assert.throws(()=>prepareHeal({inFlight:1,pendingEffects:1,targetId:'x'}),/unfinished/);
});
test('provider timeout and invalid JSON fail closed',async()=>{
 await assert.rejects(invokeProvider([process.execPath,'-e','setInterval(()=>{},1000)'],{session_id:'x'},os.tmpdir(),false,100),/deadline/);
 await assert.rejects(invokeProvider([process.execPath,'-e','console.log("not json")'],{session_id:'x'},os.tmpdir(),false),/single JSON/);
});
