import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {assertProfileConsistency,RUNTIME_DIR,PROFILE_NAME} from '../../config-paths.mjs';
import {lockSharedMaintenance,DEFAULT_PROFILE,requireProfile} from '../../profile-selection.mjs';
import {defaultSocket,ipcEndpoint} from './transport.mjs';
import {selection,assertNoSwitch,assertNoUnresolvedOwner,matches,startSelected} from '../../engine-selection.mjs';
export const RUNTIME=process.env.WEBHELM_RUNTIME_DIR||RUNTIME_DIR;
export const SOCKET=ipcEndpoint(RUNTIME);
export const LOCK=process.env.WEBHELM_LOCK||path.join(RUNTIME,'session-node.lock');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

// IPC duration is independent of the daemon's JS/Action execution timeout.
// A wedged daemon can no longer strand CLI processes indefinitely.
export function ipcTimeoutMs(op,requested) {
  if(op==='platform-run'&&Number.isSafeInteger(requested)&&requested>=1000&&requested<=1200000)return Math.max(600000,requested+120000);
  const override=Number(process.env.WEBHELM_IPC_TIMEOUT_MS);
  if(Number.isFinite(override) && override>0)
    return Math.max(50,Math.min(300000,override));
  return ({ping:5000,heartbeat:15000,list:15000,capacity:30000,
    stop:90000,'stop-all':120000,'stop-workspace':120000,
    exec:45000,'platform-run':600000,start:90000,'start-local-file':90000}[op] || 60000);
}
export async function request(payload,ensure=true){
  const borrowed=process.env.WEBHELM_HEALAGENT_SESSION_ID;
  if(borrowed){
    if(payload.op!=='exec'||payload.session_id!==borrowed)throw Error('HealAgent may only execute on its borrowed Session');
    payload={...payload,borrowed_session:true};
  }else if(ensure)await ensureDaemon();
  return new Promise((resolve,reject)=>{
    const conn=net.createConnection(SOCKET);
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
    deadlineTimer=setTimeout(()=>finish(Error('WebHelm IPC '+op+' timed out')),ipcTimeoutMs(op,payload.timeout_ms));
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
    SOCKET===defaultSocket(RUNTIME_DIR)&&
    path.resolve(LOCK)===path.resolve(RUNTIME_DIR,'session-node.lock');
  if(managedLayout){
    assertNoSwitch();
    const choice=selection();
    let p;try{p=await request({op:'ping'},false)}catch{}
    if(p?.ok){
      if(PROFILE_NAME!==DEFAULT_PROFILE&&p.profile!==PROFILE_NAME)throw Error('Running daemon Profile identity mismatch');
      if(!matches(choice,p))throw Error('Running daemon does not match persistent engine selection; refusing implicit switch');
      return p;
    }
    assertNoUnresolvedOwner();
    if(choice.engine==='rust')return startSelected(choice,request,fileURLToPath(new URL('../../node-daemon.mjs',import.meta.url)));
  }
  try{const p=await request({op:'ping'},false);if(p.ok)return p}catch{}
  const unlock=PROFILE_NAME===DEFAULT_PROFILE?()=>{}:lockSharedMaintenance();
  try{
  // Revalidate after the shared lock: deletion may have removed the Profile.
  requireProfile(PROFILE_NAME);
  // Another starter may have won before the shared lock.
  try{const p=await request({op:'ping'},false);if(p.ok)return p}catch{}
  if(!process.env.WEBHELM_CDP_URL)assertProfileConsistency();fs.mkdirSync(RUNTIME,{recursive:true,mode:0o700});if(fs.existsSync(LOCK)){let owner=0;try{owner=Number(fs.readFileSync(LOCK,'utf8').trim())}catch{};let alive=false;if(owner>0)try{process.kill(owner,0);alive=true}catch{};if(alive)throw Error(`daemon owner lock exists but socket is unreachable; refusing duplicate startup (${LOCK})`);fs.unlinkSync(LOCK)}const child=await import('node:child_process');const log=fs.openSync(path.join(RUNTIME,'session-node.log'),'a');try{child.spawn(process.execPath,[fileURLToPath(new URL('../../node-daemon.mjs',import.meta.url)),'daemon'],{detached:true,stdio:['ignore',log,log],env:process.env}).unref();}finally{fs.closeSync(log);}for(let i=0;i<100;i++){await delay(100);try{const p=await request({op:'ping'},false);if(p.ok)return p}catch{}}throw Error(`WebHelm Node daemon did not start; see ${path.join(RUNTIME,'session-node.log')}`)}finally{unlock()}}
