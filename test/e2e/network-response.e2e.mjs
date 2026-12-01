// Real Chrome and real HTTP, using a disposable browser profile. No signed-in
// website, real ChatGPT message, or production WebHelm daemon is involved.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
const root=await fs.mkdtemp(path.join(os.tmpdir(),'webhelm-response-e2e-'));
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
    res.setHeader('cache-control','no-store');
    if(req.url==='/page'){
      res.setHeader('content-type','text/html');
      res.end('<!doctype html><script>fetch("/api/turn?n=10").then(r=>r.json())</script>');
    }else if(req.url==='/api/turn?n=10'){
      res.setHeader('content-type','application/json');
      res.end(JSON.stringify({current_node:'final',ok:true}));
    }else{res.statusCode=404;res.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  session=(await handle({op:'start',url:'about:blank'})).session_id;
  const opts={url:origin+'/api/turn',navigate:origin+'/page',timeout_ms:5000};
  const r=await handle({op:'exec',session_id:session,code:'await wait_for_response('+JSON.stringify(opts)+')'});
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.deepEqual(r.value,{status:200,url:origin+'/api/turn?n=10',json:{current_node:'final',ok:true}});
  const noMatch=await handle({op:'exec',session_id:session,code:'await wait_for_response('+JSON.stringify({...opts,url:origin+'/other',timeout_ms:1000})+')'});
  assert.equal(noMatch.ok,true,JSON.stringify(noMatch));
  assert.equal(noMatch.value,null);
  console.log('Real Chrome: matched JSON response after navigation; missing response fails closed.');
}finally{
  if(session&&handle)await handle({op:'stop',session_id:session}).catch(()=>{});
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  if(chrome.exitCode===null){chrome.kill();await Promise.race([once(chrome,'exit'),sleep(5000)]);}
  await fs.rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
process.exit(0);
