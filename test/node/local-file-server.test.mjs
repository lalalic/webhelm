import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {startLocalFileServer} from '../../runtime/local-file-server.mjs';
function raw(url,requestPath,options={}){
  return new Promise((resolve,reject)=>{
    const req=http.request(url,{path:requestPath,...options},res=>{
      res.resume();res.on('end',()=>resolve(res.statusCode));
    });req.on('error',reject);req.end();
  });
}
test('temporary HTML server serves live assets and closes, with root and method boundaries',async t=>{
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'webhelm-local-file-'));
  t.after(()=>fs.rm(temp,{recursive:true,force:true}));
  const root=path.join(temp,'site');await fs.mkdir(path.join(root,'assets'),{recursive:true});
  const entry=path.join(root,'hello world.html');
  await fs.writeFile(entry,'<title>one</title>');
  await fs.writeFile(path.join(root,'assets','demo.js'),'export default 1;');
  await fs.writeFile(path.join(root,'assets','demo.wasm'),Buffer.from([0,97,115,109]));
  await fs.writeFile(path.join(root,'assets','toy.glb'),'glb');
  await fs.writeFile(path.join(temp,'private.txt'),'private');
  await fs.writeFile(path.join(root,'.env'),'secret');
  await fs.symlink(path.join(temp,'private.txt'),path.join(root,'escape.txt'));
  await fs.symlink(path.join(root,'.env'),path.join(root,'alias.txt'));
  const server=await startLocalFileServer(entry);t.after(()=>server.close());
  assert.match(server.url,/^http:\/\/127\.0\.0\.1:\d+\/hello%20world\.html$/);
  const get=p=>fetch(new URL(p,server.url));
  const page=await get(server.url);
  assert.equal(await page.text(),'<title>one</title>');
  assert.equal(page.headers.get('cache-control'),'no-store');
  await fs.writeFile(entry,'<title>two</title>');
  assert.equal(await (await get('/')).text(),'<title>two</title>');
  for(const [p,mime] of [['/assets/demo.js','text/javascript; charset=utf-8'],['/assets/demo.wasm','application/wasm'],['/assets/toy.glb','model/gltf-binary']]){
    const response=await get(p);assert.equal(response.status,200);assert.equal(response.headers.get('content-type'),mime);await response.arrayBuffer();
  }
  const head=await fetch(server.url,{method:'HEAD'});assert.equal(head.status,200);assert.equal(await head.text(),'');
  for(const p of ['/../private.txt','/%2e%2e/private.txt','/assets%2f..%2fhello%20world.html','/.env','/escape.txt','/alias.txt','/assets/'])assert.equal(await raw(server.url,p),403,p);
  assert.equal(await raw(server.url,'/assets'),404);
  assert.equal(await raw(server.url,'/missing'),404);
  assert.equal(await raw(server.url,'/%ZZ'),400);
  assert.equal(await raw(server.url,'/',{method:'POST'}),405);
  assert.equal(await raw(server.url,'/',{headers:{host:'untrusted.example'}}),403);
  const other=await startLocalFileServer(entry);t.after(()=>other.close());
  assert.notEqual(other.url,server.url);
  await server.close();await server.close();
  await assert.rejects(get('/'));
  assert.equal(await (await fetch(other.url)).text(),'<title>two</title>');
});
test('invalid and outside-root entry files fail before serving',async t=>{
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'webhelm-local-file-'));
  t.after(()=>fs.rm(temp,{recursive:true,force:true}));
  await fs.mkdir(path.join(temp,'site'));
  await fs.writeFile(path.join(temp,'external.html'),'external');
  await fs.symlink(path.join(temp,'external.html'),path.join(temp,'site','escape.html'));
  await fs.mkdir(path.join(temp,'site','dir.html'));
  for(const file of ['index.html',path.join(temp,'foo.js'),path.join(temp,'site','missing.html'),path.join(temp,'site','escape.html'),path.join(temp,'site','dir.html')])await assert.rejects(startLocalFileServer(file));
});
