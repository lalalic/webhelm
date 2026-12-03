// Real WebMCP on disposable Chrome. No signed-in website or production daemon.
import assert from 'node:assert/strict';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import net from 'node:net';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
const base=path.join(os.homedir(),'Workspace','.tmp');
await fs.mkdir(base,{recursive:true});
const root=await fs.mkdtemp(path.join(base,'webhelm-webmcp-e2e-'));
const profile=path.join(root,'chrome');
const chrome=spawn(process.env.WEBHELM_TEST_CHROME||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ['--headless=new','--enable-features=WebMCP','--disable-gpu','--no-first-run','--no-default-browser-check','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});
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
    WEBHELM_RUNTIME_DIR:path.join(root,'runtime'),
    WEBHELM_QUEUE_PAUSED:'1',
    WEBHELM_SOCKET:path.join(root,'daemon.sock'),
  });
  const daemon=await import('../../runtime/node-daemon.mjs');
  handle=daemon.handle;
  ipc=net.createServer(daemon.serve);
  await new Promise((resolve,reject)=>ipc.listen(process.env.WEBHELM_SOCKET,resolve).once('error',reject));
  server=http.createServer((req,res)=>{
    res.setHeader('cache-control','no-store');
    res.setHeader('content-type','text/html');
    res.end(`<!doctype html><button onclick="this.textContent='Clicked'">Test button</button><script>
      document.modelContext.registerTool({
        name:'get_state',description:'Read state',inputSchema:{type:'object',properties:{}},
        annotations:{readOnlyHint:true},execute:()=>({content:[{type:'text',text:JSON.stringify({conversationId:'test-id'})}]})
      });
      document.modelContext.registerTool({
        name:'set_state',description:'Change button',inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text']},
        execute:({text})=>{document.querySelector('button').textContent=text;return {content:[{type:'text',text:'updated'}]};}
      });
    </script>`);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  session=(await handle({op:'start',url:origin+'/page'})).session_id;
  const discovered=await handle({op:'exec',session_id:session,code:'await (async()=>{await wait_for_load(); return webmcp.tools({discovery_ms:500})})()'});
  assert.equal(discovered.ok,true,JSON.stringify(discovered));
  assert.equal(discovered.value.length,2);
  assert.equal(discovered.value[0].name,'get_state');
  assert.equal(discovered.value[0].annotations.readOnly,true);
  assert.deepEqual(discovered.value[0].inputSchema,{type:'object',properties:{}});
  console.log(JSON.stringify({discovered:discovered.value}));
  const cli=await promisify(execFile)(process.execPath,[
    fileURLToPath(new URL('../../bin/webhelm.mjs',import.meta.url)),
    'session','tools',session,'--discovery-ms','500'
  ]);
  const listed=JSON.parse(cli.stdout);
  assert.equal(listed.session_id,session);
  assert.deepEqual(listed.tools,discovered.value);
  console.log(JSON.stringify({cli:listed}));
  const snapshotCli=await promisify(execFile)(process.execPath,[
    fileURLToPath(new URL('../../bin/webhelm.mjs',import.meta.url)),
    'session','snapshot',session
  ]);
  const snap=JSON.parse(snapshotCli.stdout);
  assert.equal(snap.session_id,session);
  assert.equal(snap.target_id,listed.target_id);
  assert.match(snap.snapshot,/- button "Test button" \[ref=d[\w-]+\]/);
  console.log(JSON.stringify({snapshot:snap}));

  const r=await handle({op:'exec',session_id:session,code:'await (async()=>{await wait_for_load(); return webmcp.get_state({}, {discovery_ms:2000})})()'});
  assert.equal(r.ok,true,JSON.stringify(r));
  console.log(JSON.stringify({output:r.value}));
  assert.deepEqual(r.value,{content:[{type:'text',text:JSON.stringify({conversationId:'test-id'})}]});
  const write=await handle({op:'exec',session_id:session,code:'await webmcp.set_state({text:"Native write verified"})'});
  assert.equal(write.ok,true,JSON.stringify(write));
  assert.deepEqual(write.value,{content:[{type:'text',text:'updated'}]});
  const button=await handle({op:'exec',session_id:session,code:'await js("document.querySelector(\'button\').textContent")'});
  assert.equal(button.value,'Native write verified');
  const missing=await handle({op:'exec',session_id:session,code:'await helpers.webmcp.missing({}, {discovery_ms:50})'});
  assert.equal(missing.ok,true,JSON.stringify(missing));assert.equal(missing.value,null);
  console.log('Real Chrome: WebMCP discovery/invocation and absent-tool fallback passed.');
}finally{
  if(session&&handle)await handle({op:'stop',session_id:session}).catch(()=>{});
  if(ipc)await new Promise(resolve=>ipc.close(resolve));
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  if(chrome.exitCode===null){chrome.kill();await Promise.race([once(chrome,'exit'),sleep(5000)]);}
  await fs.rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
process.exit(0);
