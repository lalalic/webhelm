#!/usr/bin/env node
// Explicit live release gate. Production and test child environments must
// never be mixed. Does not install Rust or open the production queue DB.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, mkdir, cp, readFile, realpath, readdir} from 'node:fs/promises';
import {homedir} from 'node:os';
import {resolve,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';

const root=fileURLToPath(new URL('../',import.meta.url));
const {WEBHELM_MVP_ALLOW_SEND,WEBHELM_LIVE_NODE_ROOT,WEBHELM_LIVE_RUST_BIN,WEBHELM_LIVE_BUNDLED_NODE}=process.env;
const designOnly=process.argv.includes('--design-only');
const keepaliveOnly=process.argv.includes('--keepalive-only');
const popupOnly=process.argv.includes('--popup-only');
if([designOnly,keepaliveOnly,popupOnly].filter(Boolean).length>1)throw Error('Choose one no-send gate');
if(designOnly){
 assert.equal(WEBHELM_MVP_ALLOW_SEND,'0','Design-only verification must disable sends');
 const previous=JSON.parse(await readFile(process.env.WEBHELM_DESIGN_EVIDENCE,'utf8'));
 assert.equal(previous.pass,true,'Design-only requires an existing successful test thread');
 assert.match(previous.thread_url,/^https:\/\/chatgpt\.com\/c\/[a-zA-Z0-9-]+$/);
}else if(keepaliveOnly||popupOnly)assert.equal(WEBHELM_MVP_ALLOW_SEND,'0','No-send gate must disable sends');
else assert.equal(WEBHELM_MVP_ALLOW_SEND,'1','Four actual ChatGPT sends require explicit opt-in');
assert.ok(WEBHELM_LIVE_NODE_ROOT&&WEBHELM_LIVE_RUST_BIN&&WEBHELM_LIVE_BUNDLED_NODE,
 'Set WEBHELM_LIVE_NODE_ROOT, WEBHELM_LIVE_RUST_BIN, WEBHELM_LIVE_BUNDLED_NODE');
const prod=await realpath(WEBHELM_LIVE_NODE_ROOT);
const binary=await realpath(WEBHELM_LIVE_RUST_BIN);
const node=await realpath(WEBHELM_LIVE_BUNDLED_NODE);
const owner=join(homedir(),'.config/webhelm/runtime');
const profile=await realpath(join(homedir(),'.local/webhelm/chrome'));
for(const k of ['WEBHELM_RUNTIME_DIR','WEBHELM_SOCKET','WEBHELM_LOCK','WEBHELM_CDP_URL','WEBHELM_CONFIG_ROOT','WEBHELM_LOCAL_ROOT','WEBHELM_RUST_ONLY','WEBHELM_PLATFORM_DIR','WEBHELM_ACTIONS_HOME','WEBHELM_PACKS_HOME']){
 assert.equal(process.env[k],undefined,`Unset ${k} before the live gate`);
}
const {request,ensureDaemon}=await import(pathToFileURL(join(prod,'runtime/node-daemon.mjs')));
const {forceStopDaemon}=await import(pathToFileURL(join(prod,'runtime/auto-update.mjs')));
const p=await request({op:'ping'},false);
const s=await request({op:'list'},false);
const q=await request({op:'queue-list'},false);
assert.equal(p.chrome_guard?.status,'healthy');
assert.equal(p.managed_chrome?.profile_dir,profile);
assert.equal(q.items.length,0,'Active production queue; refusing live gate');
assert.ok(s.sessions.every(x=>process.argv.includes('--allow-wechat')&&x.workspace==='WeChat'),
 'Active production Sessions; refusing live gate');
assert.equal(p.version,JSON.parse(await readFile(join(root,'package.json'),'utf8')).version);
// Verify login on a temporary owned Session before stopping production.
let probe;
if(!keepaliveOnly&&!popupOnly)try{
 probe=await request({op:'start',workspace:'WebHelm',url:'https://chatgpt.com/'});
 const expression=`(()=>({origin:location.origin,login:[...document.querySelectorAll('button,a')].some(x=>/^(log in|sign in|登录)$/i.test((x.textContent||'').trim())),signup:[...document.querySelectorAll('button,a')].some(x=>/^(sign up|sign up for free|注册)$/i.test((x.textContent||'').trim())),historyLinks:document.querySelectorAll('a[href^="/c/"]').length,composer:!!document.querySelector('#prompt-textarea,[contenteditable=true]')}))()`;
 const result=await request({op:'exec',session_id:probe.session_id,code:'await wait_for_load();\nawait sleep(2);\nawait js('+JSON.stringify(expression)+')'});
 assert.equal(result.ok,true,'Could not verify ChatGPT login');
 const v=result.value;
 console.log(JSON.stringify({login_preflight:v}));
 assert.equal(v?.origin,'https://chatgpt.com','Unexpected ChatGPT destination');
 assert.ok(!v.login&&!v.signup&&v.composer,'ChatGPT login not confirmed; no live sends authorized');
}finally{
 if(probe?.session_id){
  const stopped=await request({op:'stop',session_id:probe.session_id});
  assert.equal(stopped.returned_to_idle,true,'Preflight Session cleanup failed');
 }
}
const afterProbe=await request({op:'list'},false);
assert.ok(afterProbe.sessions.every(x=>process.argv.includes('--allow-wechat')&&x.workspace==='WeChat'),'Production Sessions changed during preflight');
assert.equal((await request({op:'queue-list'},false)).items.length,0,'Production queue changed during preflight');
assert.equal((await request({op:'ping'},false)).pid,p.pid,'Production daemon changed during preflight');
const full=process.argv.includes('--full');
const scratch=await mkdtemp(join('/tmp','wh-rust-live-'));
const runtime=join(scratch,'runtime'),platforms=join(scratch,'platforms');
await mkdir(platforms,{mode:0o700});
await cp(join(homedir(),'.local/webhelm/platforms/chatgpt'),join(platforms,'chatgpt'),{recursive:true});
if(full||keepaliveOnly){
 for(const entry of await readdir(join(homedir(),'.local/webhelm/platforms'),{withFileTypes:true})){
  if(entry.isFile()&&entry.name.startsWith('_')&&entry.name.endsWith('.mjs'))
   await cp(join(homedir(),'.local/webhelm/platforms',entry.name),join(platforms,entry.name));
 }
 for(const platform of ['youtube','xhs','x','tiktok','wechat-channels']){
  await cp(join(homedir(),'.local/webhelm/platforms',platform),join(platforms,platform),{recursive:true});
 }
}
const evidence=resolve(process.env.WEBHELM_MVP_EVIDENCE_DIR||join(scratch,'evidence'));
await mkdir(evidence,{recursive:true});
const env={...process.env,WEBHELM_RUST_ONLY:'1',WEBHELM_SOURCE_MODE:'1',
 WEBHELM_RUNTIME_DIR:runtime,WEBHELM_SOCKET:join(runtime,'session-node.sock'),WEBHELM_LOCK:join(runtime,'session-node.lock'),
 WEBHELM_CONFIG_ROOT:join(runtime,'config'),WEBHELM_LOCAL_ROOT:join(runtime,'local'),WEBHELM_ACTIONS_HOME:join(runtime,'local'),
 WEBHELM_PLATFORM_DIR:platforms,WEBHELM_MVP_QUEUE_ROOT:join(runtime,'services'),WEBHELM_MVP_EVIDENCE_DIR:evidence};
let daemon,daemonDone,test,cutover=false,cancelled=false,ready=false;
const signals=['SIGINT','SIGTERM','SIGHUP'];
const interrupt=()=>{cancelled=true;if(test)test.kill('SIGTERM');};
for(const signal of signals)process.on(signal,interrupt);
try{
 // Stop the incumbent only after every path and preflight check succeeds.
 const stopped=await forceStopDaemon(p,{ipc:req=>request(req,false)});
 assert.equal(stopped.stopped,true);
 cutover=true;
 if(cancelled)throw Error('Live test cancelled');
 daemon=spawn(binary,['--isolated','--runtime-dir',runtime,'--repo-root',root,'--node',node,
  '--chrome',p.managed_chrome.chrome_path,'--platforms-root',platforms,'--live-test-port',String(p.managed_chrome.port),
  '--live-test-pid',String(p.managed_chrome.pid),'--live-test-profile',profile,'--live-test-owner-dir',owner],
  {env,stdio:['ignore','pipe','inherit']});
 daemonDone=once(daemon,'exit');
 let output='';
 daemon.stdout.on('data',b=>{
  process.stdout.write(b);
  output+=b.toString();
  for(const line of output.split('\n').slice(0,-1)){
   try{const v=JSON.parse(line);if(v.ready&&v.borrowed_chrome&&v.chrome_pid===p.managed_chrome.pid)ready=true;}catch{}
  }
  output=output.slice(output.lastIndexOf('\n')+1);
 });
 for(let i=0;i<80&&!ready&&!cancelled&&daemon.exitCode===null&&daemon.signalCode===null;i++)await sleep(250);
 assert.ok(ready&&!cancelled,'Rust daemon failed to borrow production Chrome');
 // Only this child receives the isolated test environment.
 if(popupOnly){
  test=spawn(node,[join(root,'scripts/rust-live-popup.mjs')],{cwd:root,env,stdio:'inherit'});
  const [code]=await once(test,'exit');test=null;
  assert.equal(code,0,'Popup live gate failed');
 }else if(keepaliveOnly){
  test=spawn(node,[join(root,'scripts/rust-live-keepalive.mjs')],{cwd:root,env,stdio:'inherit'});
  const [code]=await once(test,'exit');test=null;
  assert.equal(code,0,'Registered Keep Alive gate failed');
 }else if(designOnly){
  test=spawn(node,[join(root,'scripts/rust-live-design-only.mjs')],{cwd:root,env,stdio:'inherit'});
  const [code]=await once(test,'exit');test=null;
  assert.equal(code,0,'Native Design Mode retest failed');
 }else{
  test=spawn(node,[join(root,'scripts/chatgpt-three-mvps.mjs')],{cwd:root,env,stdio:'inherit'});
  const [code]=await once(test,'exit');test=null;
  assert.equal(code,0,'Real ChatGPT MVP gate failed');
  if(full){
   test=spawn(node,[join(root,'scripts/rust-live-extra.mjs')],{cwd:root,env,stdio:'inherit'});
   const [extraCode]=await once(test,'exit');test=null;
   assert.equal(extraCode,0,'Additional real Chrome gate failed');
  }
 }
}finally{
 try{
  if(daemon){
   if(daemon.exitCode===null&&daemon.signalCode===null)daemon.kill('SIGTERM');
   const [code]=await daemonDone;
   if(code!==0)process.exitCode=1;
  }
 }finally{
  if(cutover){
   // The parent process environment has never been modified, so the
   // original Node runtime can only reopen its real production socket.
   let restored;
   for(let i=0;i<180;i++){
    try{
     await ensureDaemon();
     restored=await request({op:'ping'},false);
     if(restored.chrome_guard?.status!=='healthy'){
      await request({op:'guard-check'},false);
      restored=await request({op:'ping'},false);
     }
     if(restored.chrome_guard?.status==='healthy')break;
    }catch{}
    await sleep(500);
   }
   assert.equal(restored?.version,p.version,'Failed to restore production daemon');
   assert.equal(restored?.managed_chrome?.pid,p.managed_chrome.pid,'Production Chrome identity changed');
   assert.equal(restored?.chrome_guard?.status,'healthy');
   const queue=await request({op:'queue-list'},false);
   console.log(JSON.stringify({production_restored:true,daemon_pid:restored.pid,chrome_pid:restored.managed_chrome.pid,queue:queue.items.length,evidence,test_state:scratch}));
  }
  for(const signal of signals)process.off(signal,interrupt);
 }
}
