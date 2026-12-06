import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {selectIdlePort,rememberIdlePort,readIdlePort,idleOrigin,LEGACY_IDLE_PORT} from '../../runtime/idle-config.mjs';
import {writeSettings,writeHealagent,rawSettings} from '../../runtime/webhelm-settings.mjs';

function root(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wh-config-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 return dir;
}
async function bind(port){
 const server=net.createServer();
 await new Promise((resolve,reject)=>server.once('error',reject).listen(port,'127.0.0.1',resolve));
 return server;
}
const close=s=>new Promise(r=>s.close(r));
test('fresh profiles allocate different ports and retain them across restarts and preference edits',async t=>{
 const a=root(t),b=root(t);
 const first=await bind(selectIdlePort(a,{dynamic:true})),second=await bind(selectIdlePort(b,{dynamic:true}));
 try{
  const x=rememberIdlePort(a,first.address().port),y=rememberIdlePort(b,second.address().port);
  assert.notEqual(x,y);
  writeHealagent(a,['/usr/bin/node','adapter.mjs']);writeSettings(a,true);
  assert.equal(readIdlePort(a),x);
  assert.equal(selectIdlePort(a,{dynamic:true,origin:idleOrigin(x)}),x);
  assert.equal(rawSettings(a).helpImproveActions,true);
  assert.throws(()=>rememberIdlePort(a,y),/already configured/);
  assert.throws(()=>selectIdlePort(a,{dynamic:true,origin:idleOrigin(y)}),/disagrees/);
 }finally{await Promise.all([close(first),close(second)]);}
 const restarted=await bind(selectIdlePort(a,{dynamic:true}));
 try{assert.equal(restarted.address().port,readIdlePort(a));}finally{await close(restarted);}
});
test('legacy profiles adopt existing origin without silent migration; malformed settings are never replaced',t=>{
 const a=root(t);
 assert.equal(selectIdlePort(a,{dynamic:false}),LEGACY_IDLE_PORT);
 assert.equal(selectIdlePort(a,{dynamic:true,origin:idleOrigin(LEGACY_IDLE_PORT)}),LEGACY_IDLE_PORT);
 for(const origin of ['http://evil.example:1234','https://127.0.0.1:1234','http://127.0.0.1:1234/a','http://127.0.0.1:80'])
  assert.throws(()=>selectIdlePort(a,{dynamic:true,origin}),/Invalid saved/);
 fs.writeFileSync(path.join(a,'settings.json'),'{broken');
 assert.throws(()=>rememberIdlePort(a,20001));
 assert.equal(fs.readFileSync(path.join(a,'settings.json'),'utf8'),'{broken');
});
test('concurrent configuration writer is fenced instead of losing a preference',t=>{
 const a=root(t);rememberIdlePort(a,20123);
 const lock=path.join(a,'settings.lock');fs.writeFileSync(lock,'other writer');
 assert.throws(()=>writeSettings(a,true),/EEXIST/);
 assert.equal(fs.readFileSync(lock,'utf8'),'other writer');
 assert.equal(readIdlePort(a),20123);
});
