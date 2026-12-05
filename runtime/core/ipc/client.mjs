import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {verifyPrivateWindowsPath} from '../../windows-security.mjs';
import {RUNTIME_DIR} from '../../config-paths.mjs';
import {selection,assertNoSwitch,assertNoUnresolvedOwner,matches,startSelected,candidate,installSelected} from '../../engine-selection.mjs';
export const RUNTIME=process.env.WEBHELM_RUNTIME_DIR||RUNTIME_DIR;
export const SOCKET=process.env.WEBHELM_SOCKET||path.join(RUNTIME,'session-node.sock');
export const LOCK=process.env.WEBHELM_LOCK||path.join(RUNTIME,'session-node.lock');

// IPC duration is independent of the daemon's JS/Action execution timeout.
// A wedged daemon can no longer strand CLI processes indefinitely.
export function ipcTimeoutMs(op) {
  const override=Number(process.env.WEBHELM_IPC_TIMEOUT_MS);
  if(Number.isFinite(override) && override>0)
    return Math.max(50,Math.min(300000,override));
  return ({ping:5000,heartbeat:15000,list:15000,capacity:30000,
    stop:90000,'stop-all':120000,'stop-workspace':120000,
    exec:45000,'platform-run':240000,start:90000,'start-local-file':90000,'design-start-local-file':90000}[op] || 60000);
}
export async function request(payload,ensure=true){
  if(ensure)await ensureDaemon();
  let endpoint=SOCKET;
  if(process.platform==='win32'){
    verifyPrivateWindowsPath(LOCK,false);
    const v=JSON.parse(await fs.readFile(LOCK,'utf8'));
    if(!Number.isSafeInteger(v.pid)||v.pid<=1||!/^([a-f0-9]{32})$/.test(v.nonce||''))throw Error('Invalid Windows IPC receipt');
    endpoint=String.raw`\\.\pipe\webhelm-${v.nonce}`;
  }
  return new Promise((resolve,reject)=>{
    const conn=net.createConnection(endpoint);
    const op=payload?.op||'unknown';
    let data='',settled=false,deadlineTimer;
    const finish=(error,result)=>{
      if(settled)return;
      settled=true;
      clearTimeout(deadlineTimer);
      conn.destroy();
      if(error)reject(error);
      else resolve(result);
    };
    conn.setEncoding('utf8');
    deadlineTimer=setTimeout(()=>finish(Error('WebHelm IPC '+op+' timed out')),ipcTimeoutMs(op));
    conn.on('connect',()=>conn.write(JSON.stringify(payload)+'\n'));
    conn.on('data',chunk=>{
      data+=chunk;
      if(data.length>8_000_000)return finish(Error('WebHelm IPC response too large'));
      const newline=data.indexOf('\n');
      if(newline<0)return;
      try{
        const result=JSON.parse(data.slice(0,newline));
        result.error?finish(Error(String(result.error))):finish(null,result);
      }catch(error){finish(error)}
    });
    conn.on('end',()=>{if(!settled)finish(Error('WebHelm IPC '+op+' closed without response'))});
    conn.on('error',error=>finish(error));
  });
}
export async function ensureDaemon(){
  // Explicit development-only selection; never silently spawn the legacy
  // daemon when a caller is validating the independent Rust runtime.
  if(process.env.WEBHELM_RUST_ONLY==='1'){
    const p=await request({op:'ping'},false);
    if(!p.ok||p.implementation!=='rust-development')throw Error('Expected the isolated Rust development daemon');
    return p;
  }
  const managedLayout=path.resolve(RUNTIME)===path.resolve(RUNTIME_DIR)&&
    path.resolve(SOCKET)===path.resolve(RUNTIME_DIR,'session-node.sock')&&
    path.resolve(LOCK)===path.resolve(RUNTIME_DIR,'session-node.lock');
  if(!managedLayout)throw Error('Explicit isolated Rust runtime required (WEBHELM_RUST_ONLY=1)');
  assertNoSwitch();
  const choice=selection();
  let p;try{p=await request({op:'ping'},false)}catch{}
  if(p?.ok){
    if(!matches(choice,p)||choice.engine!=='rust')throw Error('Run explicit verified Rust engine migration before using the 3.0 CLI');
    return p;
  }
  if(choice.engine==='rust')return startSelected(choice,request,null);
  assertNoUnresolvedOwner();
  // A published npm control package includes a trusted release index.
  // No npm package can replace a running legacy daemon through this path.
  const indexFile=fileURLToPath(new URL('../../release-index.json',import.meta.url));
  let index;
  try{index=JSON.parse(await fs.readFile(indexFile,'utf8'));}catch(e){
    if(e.code!=='ENOENT')throw e;
    throw Error('No Rust release selected; run webhelm engine install or switch with a verified release');
  }
  const pkg=JSON.parse(await fs.readFile(new URL('../../../package.json',import.meta.url),'utf8'));
  const {fetchRelease}=await import('../../release-fetch.mjs');
  const staged=await fetchRelease(index,pkg.version);
  const next=await candidate(staged.path,staged.sha256);
  await installSelected(next,request);
  return request({op:'ping'},false);
}
