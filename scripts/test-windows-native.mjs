// Actual Windows Chrome + native Core + CLI. A disposable USERPROFILE and
// locally served release fixture exercise the Skill bootstrap without
// touching a user's normal Profile or registering a real scheduled task.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {ensurePrivateWindowsDir,windowsChromeCommand} from '../runtime/windows-security.mjs';
import {bootstrap} from '../skills/webhelm/scripts/setup.mjs';
assert.equal(process.platform,'win32');
const source=path.resolve(process.argv[2]||'');
assert.equal(path.basename(source),'bundle','Use a verified bundle directory named bundle');
const root=fileURLToPath(new URL('../',import.meta.url));
const scratch=await fs.mkdtemp(path.join(os.tmpdir(),'wh-win-native-'));
const home=path.join(scratch,'home');
ensurePrivateWindowsDir(home);
process.env.USERPROFILE=home;process.env.HOME=home;
for(const key of Object.keys(process.env))if(key.startsWith('WEBHELM_')||key==='BU_CDP_URL')delete process.env[key];
process.env.WEBHELM_STATS_DISABLED='1';process.env.WEBHELM_MANAGED_HEADLESS='1';
const config=path.join(home,'.config/webhelm'),runtime=path.join(config,'runtime');
const local=path.join(home,'.local/webhelm');
ensurePrivateWindowsDir(local);
await fs.cp(path.join(root,'crates/core/tests/fixtures/policy-platforms'),path.join(local,'platforms'),{recursive:true});
const exec=promisify(execFile);
const sha=b=>createHash('sha256').update(b).digest('hex');
const manifest=await fs.readFile(path.join(source,'release-integrity.json'));
const metadata=JSON.parse(manifest);
assert.equal(metadata.platform,'win32');assert.equal(metadata.node_mode,'device');
assert.ok(!metadata.files.some(f=>f.path==='bin/node.exe'));
const archive=path.join(scratch,'bundle.tar.gz');
await exec('tar.exe',['-czf',archive,'-C',path.dirname(source),'bundle']);
const bytes=await fs.readFile(archive);
const asset={platform:'win32',arch:process.arch,url:'https://github.com/lalalic/webhelm/releases/download/v'+metadata.version+'/webhelm-'+metadata.version+'-win32-'+process.arch+'.tar.gz',archive_sha256:sha(bytes),manifest_sha256:sha(manifest)};
const index={schema:1,version:metadata.version,node_mode:'device',assets:[asset]};
const fetcher=async url=>{
 if(url==='https://github.com/lalalic/webhelm/releases/latest/download/release-index.json')return new Response(JSON.stringify(index),{status:200});
 if(url===asset.url)return new Response(bytes,{status:200});
 throw Error('Unexpected download URL '+url);
};
const {request}=await import('../runtime/core/ipc/client.mjs');
const {candidate,installSelected,switchEngine,selection}=await import('../runtime/engine-selection.mjs');
const {installControlPlane}=await import('../runtime/auto-update.mjs');
const {sealRelease,stageRelease}=await import('../runtime/release-integrity.mjs');
const call=(op,rest={})=>request({op,...rest},false);
const wait=async(fn,what,ms=90000)=>{
 const end=Date.now()+ms;let last;
 while(Date.now()<end){try{const v=await fn();if(v)return v;}catch(e){last=e.message;}await sleep(200);}
 throw Error(what+': '+(last||'timeout'));
};
async function stop(){
 const p=await call('ping');
 await wait(async()=>{const v=await call('upgrade-prepare');return v.ready;},'prepare');
 assert.equal((await call('upgrade-commit')).stopping,true);
 await wait(async()=>{try{await fs.lstat(path.join(runtime,'session-node.lock'));return false;}catch(e){if(e.code!=='ENOENT')throw e;}
  try{process.kill(p.supervisor_pid,0);return false;}catch(e){return e.code==='ESRCH';}
 },'clean shutdown');
}
let passed=false;
try{
 // Download and archive/manifest validation run in the actual standalone
 // Skill bootstrap. Its final installer transaction is called with
 // apply:false solely to avoid altering this runner's Task Scheduler.
 const install=await bootstrap({home,fetcher,run:async(executable,args,options)=>{
  if(args[1]==='engine'&&args[2]==='install'){
   const choice=await candidate(args[3],args[4]);
   const result=await installSelected(choice,request);
   return {stdout:JSON.stringify({...result,...installControlPlane(choice,{home,apply:false})})};
  }
  return exec(executable,args,{...options,env:process.env,windowsHide:true});
 }});
 assert.equal(install.engine,'rust');
 const choice=selection(),native=path.join(choice.release,'bin/webhelm-cli.exe');
 assert.equal(execFileSync(native,['--version'],{encoding:'utf8',env:{...process.env,PATH:process.env.SystemRoot+'\\System32'}}).trim(),metadata.version);
 const invoke=(args,input)=>JSON.parse(execFileSync(native,args,{encoding:'utf8',input,env:{...process.env,PATH:process.env.SystemRoot+'\\System32'},windowsHide:true,timeout:120000}));
 const first=invoke(['status']);assert.equal(first.implementation,'rust-production');assert.equal(first.chrome_guard.status,'healthy');
 const site=path.join(home,'page.html');
 await fs.writeFile(site,'<title>Windows native proof</title><button id="test">Windows</button>');
 const url=pathToFileURL(site).href;
 const prove=(write)=>{
  const s=invoke(['session','start','--url',url]);assert.ok(s.session_id);
  try{
   const code=write?`await wait_for_load(); console.log(await title()); console.log(JSON.stringify(events())); await js("localStorage.setItem('wh','retained');localStorage.getItem('wh')")`:`await wait_for_load(); await js("localStorage.getItem('wh')")`;
   const r=invoke(['session','exec',s.session_id],code);
   assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.value,'retained');
  }finally{invoke(['session','stop',s.session_id]);}
 };
 prove(true);
 // Real registered Queue with a worker. No external account or message.
 const ready=path.join(home,'ready'),deliveries=path.join(home,'deliveries.jsonl'),input=path.join(home,'input.json');
 await fs.writeFile(ready,'go');
 await fs.writeFile(input,JSON.stringify({idempotency_key:'windows-proof',message:'Windows native queue',group:'fixture',ready_file:ready,output_file:deliveries,mergeable:false}));
 const queued=invoke(['platform','run','proof','deliver','--config',input]);
 assert.equal(queued.result.status,'queued');
 await wait(async()=>(await fs.readFile(deliveries,'utf8')).includes('Windows native queue'),'durable queue');
 await wait(async()=>(await call('queue-list')).items.length===0,'queue drain');
 const original=await call('ping');
 // Clean same-version switch preserves the actual Windows Chrome process.
 const other=path.join(scratch,'other');
 await fs.cp(source,other,{recursive:true});await fs.unlink(path.join(other,'release-integrity.json'));
 await fs.appendFile(path.join(other,'README.md'),'\n# Windows switch fixture\n');
 const sealed=await sealRelease(other);
 const staged=await stageRelease(other,sealed.sha256,path.join(home,'.local/share/webhelm/rust-releases'));
 const next=await candidate(staged.path,staged.sha256);
 const switched=await switchEngine(next,{request,nodeEntry:null});
 assert.equal(switched.changed,true);assert.equal(switched.chrome_pid,original.managed_chrome.pid);
 installControlPlane(next,{home,apply:false});
 prove(false);
 await stop();
 // Native CLI invokes the pinned device Node only for a stopped Core.
 const recovered=invoke(['ensure']);assert.equal(recovered.chrome_guard.status,'healthy');
 assert.equal((await call('ping')).managed_chrome.pid,original.managed_chrome.pid);
 prove(false);await stop();
 console.log('WINDOWS_NATIVE_E2E_PASS',JSON.stringify({arch:process.arch,setup:true,private_pipe:true,sync_worker:true,queue:true,native_cli:true,clean_switch:true,restart:true,profile_retained:true}));
 passed=true;
}finally{
 // Only close the exact fixture-owned Chrome using its verified CDP port.
 try{await stop();}catch{}
 try{
  const state=JSON.parse(await fs.readFile(path.join(config,'managed-chrome.json'),'utf8'));
  assert.equal(path.resolve(state.profile_dir),path.join(local,'chrome'));
  windowsChromeCommand(state.pid,state.port);
  const v=await (await fetch('http://127.0.0.1:'+state.port+'/json/version')).json();
  const ws=new WebSocket(v.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
  ws.send(JSON.stringify({id:1,method:'Browser.close'}));
  await wait(()=>{try{process.kill(state.pid,0);return false;}catch(e){return e.code==='ESRCH';}},'fixture Chrome shutdown',30000);
 }catch(e){console.error('Fixture Chrome cleanup:',e.message);}
 if(passed)await fs.rm(scratch,{recursive:true,force:true,maxRetries:5,retryDelay:500});
 else console.error('Windows fixture evidence:',scratch);
}
