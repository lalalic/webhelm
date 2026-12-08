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
const root=await fs.mkdtemp(path.join(os.tmpdir(),'webhelm-agree-e2e-'));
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
      <input id="agree" type="checkbox">
      <input id="disabled" type="checkbox" disabled>
      <input id="hidden" type="checkbox" hidden>
      <input id="text" type="text">
      <input id="prevent" type="checkbox" onclick="event.preventDefault()">
      <input id="replace" type="checkbox" onclick="this.replaceWith(this.cloneNode())">
      <input id="mixed" type="checkbox">
      <input id="ambiguous" type="checkbox" checked>
      <script>
        window.clicks=0;
        document.querySelector('#agree').addEventListener('click',()=>window.clicks++);
        document.querySelector('#mixed').indeterminate=true;
        document.querySelector('#ambiguous').indeterminate=true;
      </script>`);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  session=(await handle({op:'start',url:'http://127.0.0.1:'+server.address().port})).session_id;
  const exec=code=>handle({op:'exec',session_id:session,code});
  const call=selector=>exec('await require_user_agree('+JSON.stringify(selector)+')');
  const first=await call('#agree');
  assert.equal(first.ok,true,JSON.stringify(first));
  assert.deepEqual(first.value,{checked:true,clicked:true});
  const again=await call('#agree');
  assert.equal(again.ok,true,JSON.stringify(again));
  assert.deepEqual(again.value,{checked:true,clicked:false});
  assert.equal((await exec('await js("window.clicks")')).value,1);
  for(const selector of ['#missing','input','#disabled','#hidden','#text','#prevent','#replace','#ambiguous']){
    const result=await call(selector);
    assert.equal(result.ok,false,JSON.stringify({selector,result}));
  }
  assert.equal((await exec(`await js('document.querySelector("#ambiguous").checked')`)).value,true);
  const mixed=await call('#mixed');
  assert.equal(mixed.ok,true,JSON.stringify(mixed));
  assert.deepEqual(mixed.value,{checked:true,clicked:true});
  console.log('Real Chrome: agreement helper enabled once, idempotent, rejects invalid and unconfirmed controls.');
}finally{
  if(session&&handle)await handle({op:'stop',session_id:session}).catch(()=>{});
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  if(chrome.exitCode===null){chrome.kill();await Promise.race([once(chrome,'exit'),sleep(5000)]);}
  await fs.rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
process.exit(0);
