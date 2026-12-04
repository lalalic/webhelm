import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

const MIME = new Map(Object.entries({
  '.html':'text/html; charset=utf-8', '.htm':'text/html; charset=utf-8',
  '.js':'text/javascript; charset=utf-8', '.mjs':'text/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8', '.json':'application/json', '.map':'application/json',
  '.wasm':'application/wasm', '.glb':'model/gltf-binary', '.gltf':'model/gltf+json',
  '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.webp':'image/webp',
  '.svg':'image/svg+xml', '.gif':'image/gif', '.ico':'image/x-icon',
  '.woff':'font/woff', '.woff2':'font/woff2', '.txt':'text/plain; charset=utf-8',
  '.mp4':'video/mp4', '.webm':'video/webm', '.mp3':'audio/mpeg'
}));

function inside(root, target) {
  const relative=path.relative(root,target);
  return relative!=='' && relative!=='..' && !relative.startsWith('..'+path.sep) && !path.isAbsolute(relative);
}
function safeParts(parts) {
  return parts.every(p=>p && !p.startsWith('.') && !p.includes('\\') && !p.includes('\0') && !p.includes('/'));
}

export async function startLocalFileServer(file) {
  if(typeof file!=='string'||!path.isAbsolute(file)||!/^\.html?$/i.test(path.extname(file)))
    throw Error('--file requires an absolute HTML file path');
  const root=await fs.realpath(path.dirname(file));
  const entry=path.basename(file);
  const actual=await fs.realpath(file);
  if(!safeParts([entry])||!inside(root,actual)||!safeParts(path.relative(root,actual).split(path.sep))||!(await fs.stat(actual)).isFile())
    throw Error('--file must be a regular HTML file inside its serving directory');
  let host;
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    const fail=code=>{res.writeHead(code);res.end();};
    if(req.headers.host!==host)return fail(403);
    if(req.method!=='GET'&&req.method!=='HEAD'){res.setHeader('Allow','GET, HEAD');return fail(405);}
    let handle;
    try {
      const raw=req.url.split('?')[0];
      if(!raw.startsWith('/')||raw.startsWith('//'))return fail(400);
      const parts=raw==='/'?[entry]:raw.slice(1).split('/').map(decodeURIComponent);
      if(!safeParts(parts))return fail(403);
      const actual=await fs.realpath(path.join(root,...parts));
      if(!inside(root,actual)||!safeParts(path.relative(root,actual).split(path.sep)))return fail(403);
      if(!(await fs.stat(actual)).isFile())return fail(404);
      handle=await fs.open(actual,'r');
      const stat=await handle.stat();
      if(!stat.isFile())return fail(404);
      res.writeHead(200,{'Content-Type':MIME.get(path.extname(actual).toLowerCase())||'application/octet-stream','Content-Length':stat.size});
      if(req.method==='HEAD'){res.end();return;}
      await pipeline(handle.createReadStream({autoClose:false}),res);
    }catch(error){
      if(!res.headersSent)fail(error instanceof URIError?400:404);
      else res.destroy();
    }finally{await handle?.close().catch(()=>{});}
  });
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(0,'127.0.0.1',()=>{server.removeListener('error',reject);resolve();});
  });
  host='127.0.0.1:'+server.address().port;
  let closed;
  return {url:'http://'+host+'/'+encodeURIComponent(entry),
    close(){return closed??=new Promise(resolve=>{server.close(()=>resolve());server.closeAllConnections();});}};
}
