// Real Chrome using a disposable browser profile. No signed-in
// website, real ChatGPT message, or production WebHelm daemon is involved.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
const root=await fs.mkdtemp(path.join(os.tmpdir(),'webhelm-ax-e2e-'));
const profile=path.join(root,'chrome');
const chrome=spawn(process.env.WEBHELM_TEST_CHROME||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});
let handle,session,server;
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
  });
  ({handle}=await import('../../runtime/node-daemon.mjs'));


  server=http.createServer((req,res)=>{
    res.setHeader('content-type','text/html');
    res.end(`<!doctype html>
      <span id="label">Computed permission label</span>
      <input id="agree" type="checkbox" aria-labelledby="label">
      <button disabled>Continue</button>
      <button><img alt="Native AX image button"></button>
      <div role="heading" aria-level="2">Section heading</div>
      <details><summary>More</summary>Hidden details</details>
      <input aria-label="Password" type="password" value="SNAPSHOT_SECRET_123">
      <input aria-label="Account" value="PRIVATE_INPUT_456">
      <textarea aria-label="Notes">PRIVATE_TEXTAREA_789</textarea>
      <div contenteditable aria-label="Editor">PRIVATE_EDITOR_012</div>
      <button id="hidden" hidden>Hidden control</button>`);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  session=(await handle({op:'start',url:'http://127.0.0.1:'+server.address().port})).session_id;
  const exec=async code=>{
    const r=await handle({op:'exec',session_id:session,code});
    assert.equal(r.ok,true,JSON.stringify(r));return r.value;
  };
  const snap=await exec('await snapshot()');
  console.log(snap);
  const match=/- checkbox "Computed permission label" \[ref=([^\]]+)\] \[checked=false\]/.exec(snap);
  assert.ok(match,'checkbox name and state');
  assert.match(snap,/- button "Continue" \[ref=[^\]]+\] \[disabled=true\]/);
  assert.match(snap,/- button "Native AX image button"/);
  assert.match(snap,/- heading "Section heading"/);
  assert.match(snap,/\[expanded=false\]/);
  assert.doesNotMatch(snap,/SNAPSHOT_SECRET|PRIVATE_INPUT|PRIVATE_TEXTAREA|PRIVATE_EDITOR|Hidden control/);
  const selector='[data-ref="'+match[1]+'"]';
  await exec('await click('+JSON.stringify(selector)+')');
  const next=await exec('await snapshot(true)');
  assert.match(next,/- checkbox "Computed permission label" \[ref=[^\]]+\] \[checked=true\]/);
  assert.doesNotMatch(next,/Section heading/);
  assert.doesNotMatch(next,new RegExp(match[1]));
  console.log('Real Chrome: AX names, states, filtering, password redaction and legacy ref click verified.');
}finally{
  if(session&&handle)await handle({op:'stop',session_id:session}).catch(()=>{});
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  if(chrome.exitCode===null){chrome.kill();await Promise.race([once(chrome,'exit'),sleep(5000)]);}
  await fs.rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
process.exit(0);
