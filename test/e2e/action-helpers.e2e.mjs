// Real Chrome, real CLI provider, disposable local pages only.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
const base=path.join(os.homedir(),'Workspace','.tmp');
await fs.mkdir(base,{recursive:true});
const root=await fs.mkdtemp(path.join(base,'webhelm-action-helpers-'));
const profile=path.join(root,'chrome');
const chrome=spawn(process.env.WEBHELM_TEST_CHROME||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});
let handle,session,server,ipc;
try{
  let port;
  for(let i=0;i<100&&!port;i++){
    try{port=Number((await fs.readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);}catch{}
    if(!port)await sleep(100);
  }
  assert.ok(port,'isolated browser did not start');
  Object.assign(process.env,{
    WEBHELM_CDP_URL:'http://127.0.0.1:'+port,
    WEBHELM_NO_PROFILE_EXTENSION_PROBE:'1',
    WEBHELM_CONFIG_ROOT:path.join(root,'config'),
    WEBHELM_LOCAL_ROOT:path.join(root,'local'),
    WEBHELM_PLATFORM_DIR:path.join(root,'platforms'),
    WEBHELM_PACKS_HOME:path.join(root,'packs'),
    WEBHELM_RUNTIME_DIR:path.join(root,'runtime'),
    WEBHELM_QUEUE_PAUSED:'1',
    WEBHELM_SOCKET:path.join(root,'daemon.sock'),
  });
  const fixture=path.join(root,'platforms','fixture');
  await fs.mkdir(path.join(fixture,'actions'),{recursive:true});
  await fs.writeFile(path.join(fixture,'manifest.yaml'),`platform: fixture
actions:
  repair:
    path: actions/repair.mjs
    output:
      type: object
      properties:
        title: {type: string}
      required: [title]
      additionalProperties: false
`);
  await fs.writeFile(path.join(fixture,'actions','repair.mjs'),`
export const actionHelpers={
  navigate:{description:'Navigate the owned tab to the configured second document',effect:'read',
    outputSchema:{type:'string'},execute:async({helpers,config})=>{
      await helpers.goto_url(config.url);
      return await helpers.title();
    }},
  broken:{description:'Broken selector',effect:'write',outputSchema:{type:'string'},
    execute:async()=>{throw Error('outdated selector')}},
};
export async function run({helpers}){
  try{await helpers.action.invoke('broken')}
  catch(error){return await helpers.ai.healagent({error})}
}
export async function verify({helpers,result,helperReceipts}){return helperReceipts.navigate==='Second document'&&result.title==='Second document'&&await helpers.title()===result.title}
`);
  const provider=path.join(root,'provider.mjs');
  await fs.writeFile(provider,`
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
const handoff=JSON.parse(fs.readFileSync(0,'utf8'));
assert.deepEqual(handoff.action_helpers.map(x=>x.name),['navigate','broken']);
const exec=code=>spawnSync(process.execPath,[handoff.cli,'session','exec',handoff.session_id],{input:code,encoding:'utf8'});
const broken=exec("await helpers.action.invoke('broken')");
assert.notEqual(broken.status,0);
const nav=exec("await helpers.action.invoke('navigate')");
assert.equal(nav.status,0,nav.stderr+nav.stdout);
assert.equal(JSON.parse(nav.stdout).value,'Second document');
const read=exec('await title()');
assert.equal(read.status,0,read.stderr+read.stdout);
console.log(JSON.stringify({title:JSON.parse(read.stdout).value}));
`);
  const daemon=await import('../../runtime/node-daemon.mjs');
  handle=daemon.handle;
  ipc=net.createServer(daemon.serve);
  await new Promise((resolve,reject)=>ipc.listen(process.env.WEBHELM_SOCKET,resolve).once('error',reject));
  server=http.createServer((req,res)=>{
    res.setHeader('content-type','text/html');
    res.end('<title>'+(req.url==='/second'?'Second document':'First document')+'</title>');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  session=(await handle({op:'start',url:origin+'/first'})).session_id;
  const before=await handle({op:'exec',session_id:session,code:'await title()'});
  assert.equal(before.value,'First document');
  const result=await handle({op:'platform-run',platform:'fixture',action:'repair',session_id:session,
    config:{url:origin+'/second'},healagent:[process.execPath,provider]});
  assert.equal(result.result?.ok,true,JSON.stringify(result));
  assert.equal(result.result.healed,true);
  assert.deepEqual(result.result.value,{title:'Second document'});
  const after=await handle({op:'exec',session_id:session,code:'await title()'});
  assert.equal(after.target_id,before.target_id);
  assert.equal(after.value,'Second document');
  const expired=await handle({op:'exec',session_id:session,code:'await helpers.action.tools()'});
  assert.equal(expired.ok,false);
  console.log('Real Chrome: semantic helper crosses documents, broken helper falls back to general helper, original verifier passes, lease expires.');
}finally{
  if(session&&handle)await handle({op:'stop',session_id:session}).catch(()=>{});
  if(ipc)await new Promise(resolve=>ipc.close(resolve));
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  if(chrome.exitCode===null){chrome.kill();await Promise.race([once(chrome,'exit'),sleep(5000)]);}
  await fs.rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
process.exit(0);
