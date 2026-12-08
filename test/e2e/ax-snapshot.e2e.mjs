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
      <input id="account" aria-label="Account" value="Sample account">
      <input aria-label="Empty field" value="">
      <input aria-label="Access code" name="token" type="text" value="FIXTURE_TOKEN_123">
      <input aria-label="One-time code" autocomplete="one-time-code" value="FIXTURE_OTP_456">
      <input aria-label="Marked input" data-webhelm-secure-input type="text" value="FIXTURE_MARKED_789">
      <select aria-label="Region"><option value="ca" selected>Canada</option></select>
      <select aria-label="Choices" multiple><option value="a" selected>Alpha</option><option value="b" selected>Beta</option></select>
      <input aria-label="Long value" id="long">
      <script>document.getElementById('long').value='x'.repeat(1001)</script>
      <textarea aria-label="Notes">Sample notes</textarea>
      <div contenteditable aria-label="Editor">Sample editor</div>
      <button id="hidden" hidden>Hidden control</button>`);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  session=(await handle({op:'start',url:'http://127.0.0.1:'+server.address().port})).session_id;
  const exec=async code=>{
    const r=await handle({op:'exec',session_id:session,code});
    assert.equal(r.ok,true,JSON.stringify(r));return r.value;
  };
  const snap=await exec('await snapshot()');
  console.log("Initial snapshot checked.");
  const match=/- checkbox "Computed permission label" \[ref=([^\]]+)\] \[checked=false\]/.exec(snap);
  assert.ok(match,'checkbox name and state');
  assert.match(snap,/- button "Continue" \[ref=[^\]]+\] \[disabled=true\]/);
  assert.match(snap,/- button "Native AX image button"/);
  assert.match(snap,/- heading "Section heading"/);
  assert.match(snap,/\[expanded=false\]/);
  assert.doesNotMatch(snap,/SNAPSHOT_SECRET|FIXTURE_TOKEN|FIXTURE_OTP|FIXTURE_MARKED|Hidden control/);
  for(const label of ['Password','Access code','One-time code','Marked input']){
    const line=snap.split('\n').find(x=>x.includes('"'+label+'"'));
    assert.ok(line?.includes('[value=REDACTED]'),label);
  }
  for(const [label,value] of [['Account','Sample account'],['Empty field',''],['Notes','Sample notes'],['Editor','Sample editor'],['Region','ca'],['Choices',['a','b']]]){
    const line=snap.split('\n').find(x=>x.includes('"'+label+'"'));
    assert.ok(line?.includes('[value='+JSON.stringify(value)+']'),label);
  }
  const long=snap.split('\n').find(x=>x.includes('"Long value"'));
  assert.ok(long.includes('[value='+JSON.stringify('x'.repeat(1000))+'] [value_truncated=true]'));

  const selector='[data-ref="'+match[1]+'"]';
  await exec('await click('+JSON.stringify(selector)+')');
  const next=await exec('await snapshot(true)');
  assert.match(next,/- checkbox "Computed permission label" \[ref=[^\]]+\] \[checked=true\]/);
  assert.doesNotMatch(next,/Section heading/);
  assert.doesNotMatch(next,new RegExp(match[1]));
  await exec("await fill_input('#account','Updated account')");
  assert.match(await exec('await snapshot()'),/\[value="Updated account"\]/);
  console.log('Real Chrome: AX names, states, filtering, editable values, sensitive redaction, truncation and legacy ref click verified.');
}finally{
  if(session&&handle)await handle({op:'stop',session_id:session}).catch(()=>{});
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  if(chrome.exitCode===null){chrome.kill();await Promise.race([once(chrome,'exit'),sleep(5000)]);}
  await fs.rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
process.exit(0);
