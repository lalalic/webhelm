import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {CONFIG_ROOT,PROFILE_NAME} from './config-paths.mjs';
import {reservedProfilePorts} from './profile-selection.mjs';
import {selectIdlePort,rememberIdlePort,idleOrigin,IDLE_STATUS_EXPRESSION,configureIdleExpression} from './idle-config.mjs';
import {connect} from './extension-direct-update.mjs';
const routes=new Set(['helm.html','workspace.html','workspace-page.mjs','i18n.mjs','idle-commerce.mjs','idle-bridge.mjs','commerce-config.mjs','ad-creative.mjs','ad-placeholder.svg','ad-placeholder-zh.svg','_locales/en/messages.json','_locales/zh_CN/messages.json']);
const mime={'.html':'text/html; charset=utf-8','.mjs':'text/javascript; charset=utf-8','.svg':'image/svg+xml','.json':'application/json; charset=utf-8'};
export async function startIdleHost(root=fileURLToPath(new URL('./extension/',import.meta.url)),{port=0}={}){
  const server=http.createServer({maxHeaderSize:4096,requestTimeout:3000,headersTimeout:3000},async(req,res)=>{
    const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer','Cross-Origin-Resource-Policy':'same-origin','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' https://webhelm-commerce-production.lalalic-48f.workers.dev; img-src 'self' https: blob: data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",Connection:'close'};
    const reply=(code,body,type='text/plain; charset=utf-8')=>{res.writeHead(code,{...headers,'Content-Type':type,'Content-Length':Buffer.byteLength(body)});res.end(req.method==='HEAD'?undefined:body);};
    if(!['GET','HEAD'].includes(req.method)||req.headers.host!=='127.0.0.1:'+server.address().port)return reply(403,'Forbidden');
    const route=req.url.split('?')[0];
    if(route==='/health')return reply(200,'webhelm-idle-v1');
    const file=route.slice(1);
    if(!routes.has(file))return reply(404,'Not found');
    try{return reply(200,await fs.readFile(path.join(root,file)),mime[path.extname(file)]);}
    catch{return reply(404,'Not found');}
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
  return server;
}

// Fresh MV3 workers may still be starting when Chrome reports the extension
// installed. Retry only read-only readiness failures before binding the port.
async function idleStatus(c){
  let last;
  for(let attempt=0;attempt<3;attempt++){
    try{return await c.evaluate(IDLE_STATUS_EXPRESSION)}
    catch(error){last=error;if(!/CDP timeout: Runtime.evaluate|Extension worker unavailable|browserWorkspaceManagerRpc is not a function/.test(error.message))throw error}
    await new Promise(r=>setTimeout(r,250));
  }
  last.idleReadinessFailure=true;
  throw last;
}
export async function configureIdleHost(endpoint,{config=CONFIG_ROOT,existing=null,open=connect,listen=startIdleHost}={}){
  const c=await open(endpoint);
  let server=existing;
  try{
    const state=await idleStatus(c);
    const port=selectIdlePort(config,state);
    if(server&&server.address().port!==port)throw Error('Running Idle host differs from configuration');
    if(!server){
      // An OS-assigned port must not reuse another stopped Profile's persisted
      // origin. The remembered origin is never silently changed.
      const reserved=reservedProfilePorts(PROFILE_NAME);
      if(port&&reserved.has(port))throw Error('Saved Idle port belongs to another Profile');
      for(let i=0;i<20;i++){
        server=await listen(undefined,{port});
        if(!reserved.has(server.address().port))break;
        await new Promise(r=>server.close(r));server=null;
      }
      if(!server)throw Error('Unable to allocate an independent Idle port');
    }
    const actual=server.address().port;
    rememberIdlePort(config,actual);
    if(state.dynamic&&state.origin===null){
      const origin=idleOrigin(actual),result=await c.evaluate(configureIdleExpression(origin));
      if(!result?.ok||result.result?.origin!==origin)throw Error('Idle origin configuration failed');
    }
    return server;
  }catch(error){if(server&&!existing)await new Promise(r=>server.close(r));throw error;}
  finally{c.close();}
}
