import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {request} from './node-daemon.mjs';
import {acquireMaintenanceLock} from './maintenance-lock.mjs';
import {activateRuntime,currentRuntimePath,installLoginGuard,installRuntimeUpdate,migrateLegacyRuntimeCli,stageRuntimeForLoginGuard} from './login-guard.mjs';

const REGISTRY='https://registry.npmjs.org';
const SOURCE=fileURLToPath(new URL('../',import.meta.url));
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

export function compareVersions(a,b) {
  const parts=v=>{
    if(typeof v!=='string'||!/^\d+\.\d+\.\d+$/.test(v))throw Error(`Invalid Runtime version: ${v}`);
    return v.split('.').map(Number);
  };
  const x=parts(a),y=parts(b);
  for(let i=0;i<3;i++)if(x[i]!==y[i])return Math.sign(x[i]-y[i]);
  return 0;
}

// The Skill launcher may use a persistent npx cache with a stale packument.
// New versions can appear in npm view yet still fail ETARGET at npm install.
// Always query via an isolated, disposable npm cache.
export function npmLatest({run=execFileSync}={}) {
  const cache=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-npm-metadata-'));
  try{
    const value=run('npm',['view','webhelm-nodejs@latest','version','--json','--registry='+REGISTRY,
      '--cache='+cache,'--prefer-online','--fetch-retries=0','--fetch-timeout=8000'],
      {encoding:'utf8',timeout:15000,stdio:['ignore','pipe','pipe']});
    const version=JSON.parse(value);
    compareVersions(version,version);
    return version;
  }finally{fs.rmSync(cache,{recursive:true,force:true});}
}

// npm installs into an isolated temporary prefix; lifecycle scripts never run.
// The existing offline staging contract (Runtime + yaml) remains unchanged.
export function downloadRuntime(version,{home=os.homedir(),run=execFileSync}={}) {
  compareVersions(version,version);
  const cached=path.join(home,'.local/share/webhelm',`runtime-${version}`);
  try {
    const pkg=JSON.parse(fs.readFileSync(path.join(cached,'package.json'),'utf8'));
    const ext=JSON.parse(fs.readFileSync(path.join(cached,'runtime/extension/manifest.json'),'utf8'));
    if(pkg.name==='webhelm-nodejs' && pkg.webhelmEngine==='node' && pkg.version===version && ext.version===version &&
       fs.existsSync(path.join(cached,'node_modules/yaml/package.json')) &&
       fs.existsSync(path.join(cached,'runtime/auto-update.mjs')))
      return {path:cached,version,updated:false};
  }catch{}
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-npm-upgrade-'));
  try {
    run('npm',['install','--prefix',temp,'--no-save','--omit=dev','--ignore-scripts',
      '--no-audit','--no-fund','--package-lock=false','--fetch-retries=0',
      '--registry='+REGISTRY,'--cache='+path.join(temp,'.npm-cache'),
      '--prefer-online','webhelm-nodejs@'+version],
      {timeout:120000,stdio:['ignore','pipe','pipe']});
    const source=path.join(temp,'node_modules/webhelm-nodejs');
    const manifest=JSON.parse(fs.readFileSync(path.join(source,'package.json'),'utf8'));
    const extension=JSON.parse(fs.readFileSync(path.join(source,'runtime/extension/manifest.json'),'utf8'));
    if(manifest.name!=='webhelm-nodejs'||manifest.webhelmEngine!=='node'||manifest.version!==version||extension.version!==version)
      throw Error('npm Runtime/Extension version verification failed');
    if(!fs.existsSync(path.join(source,'runtime/node-daemon.mjs')))throw Error('Node.js release has no Node Core');
    if(Object.keys(manifest.dependencies||{}).some(name=>name!=='yaml'))
      throw Error('Runtime dependencies changed; offline staging requires a review');
    return stageRuntimeForLoginGuard({home,source,yamlSource:path.join(temp,'node_modules/yaml')});
  }finally{fs.rmSync(temp,{recursive:true,force:true});}
}

// Explicit --force only. Verify the PID against the local daemon lock and
// live IPC identity before sending SIGTERM. Never signal managed Chrome.
export async function forceStopDaemon(daemon,{home=os.homedir(),ipc=req=>request(req,false),
    lockPath=process.env.WEBHELM_LOCK||path.join(home,'.config/webhelm/runtime/session-node.lock'),
    signal=process.kill,inspect=pid=>execFileSync('ps',['-p',String(pid),'-o','command='],
      {encoding:'utf8',timeout:5000}),timeoutMs=30000}={}) {
  const pid=daemon?.pid;
  if(!Number.isSafeInteger(pid)||pid<=1||pid===process.pid)
    throw Error('Refusing forced upgrade: invalid daemon PID');
  const owner=Number(fs.readFileSync(lockPath,'utf8').trim());
  if(owner!==pid)throw Error('Refusing forced upgrade: daemon lock PID mismatch');
  const command=await inspect(pid);
  if(!/node-daemon\.mjs\s+daemon(?:\s|$)/.test(command))
    throw Error('Refusing forced upgrade: PID is not a WebHelm daemon');
  const live=await ipc({op:'ping'});
  if(live?.pid!==pid||live.version!==daemon.version)
    throw Error('Refusing forced upgrade: daemon identity changed');
  signal(pid,'SIGTERM');
  const deadline=Date.now()+timeoutMs;
  while(Date.now()<deadline){
    // Lock removal follows shutdown cleanup, including queue worker teardown.
    if(!fs.existsSync(lockPath))return {stopping:true,stopped:true,pid};
    await sleep(100);
  }
  return {stopping:true,stopped:false,pid};
}

// Inject ports for isolated tests. Production never imports npm code or
// touches another Chrome profile to decide whether to upgrade.
export async function upgradeRuntime({home=os.homedir(),source=SOURCE,nodePath=process.execPath,
    latest=npmLatest,download=downloadRuntime,ipc=req=>request(req,false),
    installGuard=installLoginGuard,installPoller=installRuntimeUpdate,
    activate=activateRuntime,verify=null,restart=forceStopDaemon,apply=true,force=false,localCandidate=false}={}) {
  if(process.env.WEBHELM_SOURCE_MODE==='1'&&!localCandidate)return {status:'source_checkout',upgraded:false};
  const unlock=acquireMaintenanceLock(path.join(home,'.config/webhelm/runtime'));
  if(!unlock)return {status:'already_running',upgraded:false};
  let prepared=false,prior=null,switched=false,committed=false;
  try {
    const engineFile=path.join(home,'.config/webhelm/engine-selection.json');
    const switchFile=path.join(home,'.config/webhelm/engine-switch.lock');
    if(fs.existsSync(switchFile))return {status:'deferred',upgraded:false,reason:'engine_switch_in_progress'};
    if(fs.existsSync(engineFile)){
      const selected=JSON.parse(fs.readFileSync(engineFile,'utf8'));
      if(selected.schema!==1||!['node','rust'].includes(selected.engine))throw Error('Invalid engine selection; refusing npm upgrade');
      if(selected.engine==='rust')return {status:'deferred',upgraded:false,reason:'rust_runtime_requires_verified_bundle'};
    }
    const local=JSON.parse(fs.readFileSync(path.join(source,'package.json'),'utf8')).version;
    let published;
    try{published=await latest();}catch(error){
      if(/E404|ETARGET|ENOVERSIONS|404 Not Found|No match found/i.test(String(error.stderr||'')+' '+error.message))return {status:'deferred',upgraded:false,reason:'nodejs_release_channel_not_published'};
      throw error;
    }
    const target=compareVersions(published,local)>0?published:local;
    let daemon=null;
    try{daemon=await ipc({op:'ping'});}catch{}
    if(daemon?.implementation==='rust-development'||daemon?.implementation==='rust-production')
      return {status:'deferred',upgraded:false,reason:'rust_runtime_requires_verified_bundle',daemon_version:daemon.version};
    if(daemon?.version && compareVersions(daemon.version,target)>0)
      return {status:'daemon_newer',upgraded:false,daemon_version:daemon.version,latest:published};
    const current=currentRuntimePath(home);
    const currentTarget=fs.existsSync(current)?fs.realpathSync(current):null;
    const upToDate=daemon?.version===target && currentTarget &&
      fs.existsSync(path.join(currentTarget,'package.json')) &&
      JSON.parse(fs.readFileSync(path.join(currentTarget,'package.json'),'utf8')).version===target;
    if(upToDate&&!force&&!localCandidate)return {status:'current',upgraded:false,version:target,global_cli:migrateLegacyRuntimeCli({home})};
    // Stage before requesting the daemon to drain; download may take time.
    let staged;
    try{
      staged=compareVersions(target,local)>0
        ? await download(target,{home}) : stageRuntimeForLoginGuard({home,source,yamlSource:fs.existsSync(path.join(source,'node_modules/yaml/package.json'))?path.join(source,'node_modules/yaml'):null});
    }catch(error){
      const cause=String(error.stderr||'')+' '+String(error.message||'');
      if(/\b(?:ETARGET|ENOVERSIONS|E404)\b/.test(cause))
        return {status:'deferred',upgraded:false,reason:'npm_release_not_yet_resolvable',
          latest:target,detail:'npm registry or cache has not propagated the release; retry later'};
      throw error;
    }
    if(localCandidate&&!force&&upToDate&&currentTarget===staged.path)return {status:'current',upgraded:false,version:target};
    if(daemon && (!force || daemon.force_handoff===true || (daemon.session_count??1)>0)){
      let gate;
      try{gate=await ipc({op:'upgrade-prepare',...(force&&daemon.force_handoff===true?{force:true}:{})});}
      catch(error){return {status:'deferred',upgraded:false,reason:'daemon_upgrade_protocol_unavailable',detail:error.message,latest:target};}
      if(!gate?.ready)return {status:'deferred',upgraded:false,reason:force&&!daemon.force_handoff?'legacy_force_handoff_unavailable':gate?.reason||'daemon_busy',latest:target,session_count:gate?.session_count,detail:gate?.detail};
      prepared=true;
    }
    prior=currentTarget;
    activate(staged.path,{home});switched=true;
    const global_cli=migrateLegacyRuntimeCli({home});
    const cliPath=path.join(current,'bin/webhelm.mjs');
    const guard=installGuard({home,cliPath,nodePath,apply});
    const poller=installPoller({home,cliPath,nodePath,apply});
    if(['staged_not_loaded','skipped'].includes(guard.status)||
       ['staged_not_loaded','skipped'].includes(poller.status))throw Error('Runtime LaunchAgent activation failed');
    if(force && daemon && !prepared){
      const stopped=await restart(daemon,{home,ipc});
      if(!stopped?.stopping)throw Error('Forced daemon restart was not accepted');
      committed=true;
      if(!stopped.stopped)return {status:'deferred',upgraded:false,
        reason:'daemon_shutdown_timeout',daemon_pid:daemon.pid,latest:target,
        forced:true,warning:'SIGTERM sent; runtime pointer updated but daemon has not completed shutdown'};
    }else if(prepared){
      const result=await ipc({op:'upgrade-commit'});
      if(!result?.stopping)throw Error('Daemon did not accept Runtime cutover');
      prepared=false;committed=true;
      // SIGTERM completes the daemon's lock/socket cleanup. Never kill Chrome.
      for(let i=0;i<100;i++){
        try{const ping=await ipc({op:'ping'});if(ping?.pid!==daemon.pid)break;}
        catch{break;}
        await sleep(100);
      }
    }
    const run=verify||(()=>{
      execFileSync(nodePath,[cliPath,'ensure'],{encoding:'utf8',timeout:90000,stdio:['ignore','pipe','pipe'],env:{...process.env,WEBHELM_SOURCE_MODE:'0'}});
      const result=execFileSync(nodePath,[cliPath,'status'],{encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe']});
      return JSON.parse(result.trim().split('\n').at(-1));
    });
    const state=await run();
    if(state.implementation&&state.implementation!=='node')throw Error('Cutover selected a non-Node Runtime');
    if(daemon?.managed_chrome?.pid&&state.managed_chrome?.pid!==daemon.managed_chrome.pid)throw Error('Managed Chrome identity changed during Runtime upgrade');
    if(state.version!==target)throw Error(`Cutover verification failed: ${state.version} !== ${target}`);
    return {status:'upgraded',upgraded:true,from:daemon?.version||null,to:target,
      daemon_pid:state.daemon?.pid||null,global_cli,guard:guard.status,auto_update:poller.status,
      ...(force?{forced:true,sessions_before_restart:daemon?.session_count??null}:{})};
  }catch(error){
    // Never point new clients at an old Runtime after a committed daemon
    // cutover: the new daemon may already be serving requests.
    if(switched && !committed){
      try{
        if(prior)activate(prior,{home});
        else fs.unlinkSync(currentRuntimePath(home));
        const cliPath=prior?path.join(currentRuntimePath(home),'bin/webhelm.mjs'):path.join(source,'bin/webhelm.mjs');
        installGuard({home,cliPath,nodePath,apply});
        installPoller({home,cliPath,nodePath,apply});
      }catch(rollbackError){error.message+=`; rollback failed: ${rollbackError.message}`;}
    }
    throw error;
  }finally{
    if(prepared)await ipc({op:'upgrade-release'}).catch(()=>{});
    unlock();
  }
}
