import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {defaultSocket,ipcEndpoint,isFileSocket} from '../../runtime/core/ipc/transport.mjs';

test('Windows local pipe names are deterministic, case insensitive and distinct per profile',()=>{
 const dir='C:/Users/Fixture/.config/webhelm/runtime';
 const name=defaultSocket(dir,'win32');
 assert.match(name,/^\\\\\.\\pipe\\webhelm-[a-f0-9]{40}$/);
 assert.equal(name,defaultSocket(dir.toUpperCase(),'win32'));
 assert.notEqual(name,defaultSocket('C:/Users/Other/.config/webhelm/runtime','win32'));
 assert.equal(ipcEndpoint(dir,{platform:'win32',override:name}),name);
 assert.throws(()=>ipcEndpoint(dir,{platform:'win32',override:'\\\\server\\pipe\\foreign'}),/local named pipe/);
 assert.equal(isFileSocket('win32'),false);
});
test('actual daemon IPC and graceful cutover work with the platform transport',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-ipc-'));
 const runtime=path.join(root,'runtime'),socket=defaultSocket(runtime),lock=path.join(runtime,'session-node.lock');
 const platforms=path.join(root,'platforms');fs.mkdirSync(platforms);
 const log=fs.openSync(path.join(root,'daemon.log'),'a');
 const entry=fileURLToPath(new URL('../../runtime/node-daemon.mjs',import.meta.url));
 const env={...process.env,WEBHELM_CONFIG_ROOT:path.join(root,'config'),WEBHELM_LOCAL_ROOT:path.join(root,'local'),
  WEBHELM_RUNTIME_DIR:runtime,WEBHELM_SOCKET:socket,WEBHELM_LOCK:lock,WEBHELM_PLATFORM_DIR:platforms,
  WEBHELM_CDP_URL:'http://127.0.0.1:1',WEBHELM_NO_PROFILE_EXTENSION_PROBE:'1',WEBHELM_QUEUE_PAUSED:'1',
  WEBHELM_SITE_HEARTBEAT_POLL_MS:'600000',WEBHELM_STATS_DISABLED:'1'};
 const child=spawn(process.execPath,[entry,'daemon'],{env,stdio:['ignore',log,log]});
 const exited=once(child,'exit');
 t.after(async()=>{
  if(child.exitCode===null&&child.signalCode===null){child.kill();await exited;}
  fs.closeSync(log);fs.rmSync(root,{recursive:true,force:true});
 });
 async function request(op){
  return new Promise((resolve,reject)=>{
   const c=net.createConnection(socket);let data='';
   const timer=setTimeout(()=>{c.destroy();reject(Error('IPC timeout'));},3000);
   c.setEncoding('utf8');c.on('connect',()=>c.write(JSON.stringify({op})+'\n'));
   c.on('data',chunk=>{data+=chunk;if(data.includes('\n')){clearTimeout(timer);c.destroy();resolve(JSON.parse(data.split('\n')[0]));}});
   c.on('error',e=>{clearTimeout(timer);reject(e);});
  });
 }
 let ping;
 for(let i=0;i<100;i++){try{ping=await request('ping');break;}catch{await sleep(100);}}
 assert.equal(ping?.pid,child.pid,fs.readFileSync(path.join(root,'daemon.log'),'utf8'));
 let prepared;
 for(let i=0;i<100;i++){prepared=await request('upgrade-prepare');if(prepared.ready)break;await sleep(100);}
 assert.equal(prepared.ready,true,JSON.stringify(prepared));
 assert.equal((await request('upgrade-commit')).stopping,true);
 const [code,signal]=await exited;
 assert.equal(code,0);assert.equal(signal,null);assert.equal(fs.existsSync(lock),false);
 await assert.rejects(request('ping'));
});
