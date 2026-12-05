// Smoke the actual packaged executable and CLI without source Runtime, using only device Node. Uses a disposable Chrome profile and trusted fixture.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';

const exec=promisify(execFile);
const bundle=path.resolve(process.argv[2]||'');
const fixture=path.resolve(fileURLToPath(new URL('../crates/core/tests/fixtures/policy-platforms',import.meta.url)));
const chrome=process.env.WEBHELM_TEST_CHROME||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const scratch=await fs.mkdtemp('/tmp/wh-bundle-');
const runtime=path.join(scratch,'runtime');
const env={...process.env,PATH:path.dirname(process.execPath)+':/usr/bin:/bin',WEBHELM_DEV_RUNTIME:runtime,
 WEBHELM_DEV_CHROME:chrome,WEBHELM_DEV_PLATFORM_DIR:fixture};
for(const name of ['WEBHELM_CDP_URL','WEBHELM_SOCKET','WEBHELM_LOCK','WEBHELM_RUNTIME_DIR','WEBHELM_PACKS_HOME'])delete env[name];
const manifest=JSON.parse(await fs.readFile(path.join(bundle,'bundle-manifest.json'),'utf8'));
assert.equal(manifest.implementation,'rust-development');
const node=process.execPath,cli=path.join(bundle,'bin/webhelm');
assert.equal(manifest.node_mode,'device');
await assert.rejects(fs.lstat(path.join(bundle,'bin/node')),e=>e.code==='ENOENT');
let child,exited=false,output='',errors='';
async function invoke(args){
 const r=await exec(cli,args,{env,timeout:30000,maxBuffer:2*1024*1024});
 return JSON.parse(r.stdout);
}
async function poll(fn,ms=20000){
 const deadline=Date.now()+ms;
 while(Date.now()<deadline){
  if(exited)throw Error('Bundle daemon exited: '+errors);
  const result=await fn();
  if(result)return result;
  await sleep(100);
 }
 throw Error('Bundle E2E timed out: '+errors);
}
try{
 const version=await exec(node,['--version'],{env});
 assert.ok(version.stdout.trim());
 assert.equal((await exec(cli,['--version'],{env})).stdout.trim(),JSON.parse(await fs.readFile(path.join(bundle,'package.json'),'utf8')).version);
 await assert.rejects(exec(cli,['setup'],{env}));
 child=spawn(path.join(bundle,'bin/webhelm-dev-daemon'),[],{env,stdio:['ignore','pipe','pipe']});
 child.stdout.on('data',b=>{output+=b;});
 child.stderr.on('data',b=>{errors+=b;});
 const done=once(child,'exit');
 child.on('exit',()=>{exited=true;});
 await poll(async()=>{try{return (await invoke(['session','list'])).session_count===0}catch{return false;}});
 const start=await invoke(['session','start','--url','data:text/html,<title>Packaged Rust</title>']);
 const code=path.join(scratch,'test.mjs');
 await fs.writeFile(code,'await wait_for_load();\nawait title()');
 const r=await invoke(['session','exec',start.session_id,'--code-file',code]);
 assert.equal(r.value,'Packaged Rust');
 assert.equal((await invoke(['session','stop',start.session_id])).returned_to_idle,true);
 // Real packaged Node Action + Rust scheduler + original persisted policy.
 const config=path.join(scratch,'config.json'),ready=path.join(scratch,'ready'),deliveries=path.join(scratch,'deliveries.jsonl');
 await fs.writeFile(ready,'go');
 await fs.writeFile(config,JSON.stringify({idempotency_key:'bundle-proof',message:'Bundle ACK',group:'bundle',ready_file:ready,output_file:deliveries,mergeable:false}));
 const queued=await invoke(['platform','run','proof','deliver','--config',config]);
 assert.equal(queued.result.status,'queued');
 await poll(async()=>{try{return (await fs.readFile(deliveries,'utf8')).includes('Bundle ACK')}catch{return false;}});
 // SIGTERM drains the active queue receipt and releases its Session.
 child.kill('SIGTERM');
 const [status]=await Promise.race([done,sleep(30000).then(()=>{throw Error('Bundle shutdown timeout');})]);
 assert.equal(status,0,errors+'\n'+output);
 const db=new DatabaseSync(path.join(runtime,'services/queues/proof/delivery.sqlite3'),{readOnly:true});
 try{
  assert.deepEqual({...db.prepare('SELECT state,attempts,receipt FROM items WHERE id=?').get(queued.result.queue_id)},{state:'SENT',attempts:1,receipt:'dom-click'});
 }finally{db.close();}
 assert.equal(JSON.parse((await fs.readFile(deliveries,'utf8')).trim()).message,'Bundle ACK');
 const receipts=output.split('\n').flatMap(line=>{try{return[JSON.parse(line)]}catch{return[]}});
 assert.equal(receipts.find(x=>x.stopped)?.held_leases,0);
 await assert.rejects(fs.stat(path.join(runtime,'session-node.sock')));
 await assert.rejects(exec(cli,['session','list'],{env}));
 console.log(JSON.stringify({ok:true,node:manifest.node,arch:manifest.arch,source_runtime:false,system_node_in_path:true,queue_receipt:'SENT',attempts:1,held_leases:0}));
}finally{
 if(child&&!exited){child.kill('SIGTERM');await Promise.race([once(child,'exit'),sleep(5000)]).catch(()=>{});if(!exited)child.kill('SIGKILL');}
 await fs.rm(scratch,{recursive:true,force:true,maxRetries:10,retryDelay:100});
}
