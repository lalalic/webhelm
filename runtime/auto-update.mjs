import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {request} from './core/ipc/client.mjs';
import {selection,candidate,switchEngine} from './engine-selection.mjs';
import {installWindowsControl} from './windows-control.mjs';
import {releaseNode} from './device-node.mjs';
import {fetchRelease,githubReleaseIndex} from './release-fetch.mjs';
import {activateRuntime,currentRuntimePath,installLoginGuard,installRuntimeUpdate,migrateLegacyRuntimeCli} from './login-guard.mjs';

const REGISTRY='https://registry.npmjs.org';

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
    const value=run('npm',['view','webhelm','version','--json','--registry='+REGISTRY,
      '--cache='+cache,'--prefer-online','--fetch-retries=0','--fetch-timeout=8000'],
      {encoding:'utf8',timeout:15000,stdio:['ignore','pipe','pipe']});
    const version=JSON.parse(value);
    compareVersions(version,version);
    return version;
  }finally{fs.rmSync(cache,{recursive:true,force:true});}
}

// Fetch only npm metadata/control package through the npm registry. npm
// verifies its dist integrity; no lifecycle scripts are executed.
export function downloadIndex(version,{run=execFileSync}={}){
 compareVersions(version,version);
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'wh-npm-index-'));
 try{
  run('npm',['install','--prefix',temp,'--no-save','--omit=dev','--ignore-scripts','--no-audit','--no-fund','--package-lock=false','--registry='+REGISTRY,'--cache='+path.join(temp,'cache'),'--prefer-online','webhelm@'+version],
    {timeout:120000,stdio:['ignore','pipe','pipe']});
  const root=path.join(temp,'node_modules/webhelm');
  const pkg=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
  if(pkg.name!=='webhelm'||pkg.version!==version)throw Error('Runtime index version mismatch');
  return JSON.parse(fs.readFileSync(path.join(root,'runtime/release-index.json'),'utf8'));
 }finally{fs.rmSync(temp,{recursive:true,force:true});}
}

export function installControlPlane(choice,{home=os.homedir(),apply=true}={}){
 // Stage control code at the stable path; the selected immutable bundle
 // owns Rust and records the validated device Node path. No npm cache is needed at login.
 activateRuntime(choice.release,{home});
 const cliPath=path.join(currentRuntimePath(home),'bin/webhelm.mjs');
 const nodePath=releaseNode(choice.release,{home});
 if(process.platform==='win32')return installWindowsControl({home,cliPath:path.join(currentRuntimePath(home),'bin/webhelm-cli.exe'),nodePath,apply});
 return {global_cli:migrateLegacyRuntimeCli({home,nodePath}),
   login_guard:fs.existsSync(path.join(choice.release,'bin/webhelm-cli'))?installLoginGuard({home,cliPath:path.join(currentRuntimePath(home),'bin/webhelm-cli'),deviceNodePath:nodePath,apply}):installLoginGuard({home,cliPath,nodePath,apply}),
   auto_update:installRuntimeUpdate({home,cliPath,nodePath,apply})};
}

export async function upgradeRuntime({home=os.homedir(),latest=null,index=null,download=fetchRelease,
 requestFn=request,apply=true,force=false}={}){
 if(force)throw Error('3.x upgrade never force-stops active work');
 if(process.env.WEBHELM_SOURCE_MODE==='1')return {status:'source_checkout',upgraded:false};
 if(process.platform==='win32')return {status:'deferred',upgraded:false,reason:'windows_cross_version_rollback_not_verified'};
 const selected=selection();
 if(selected.engine!=='rust')return {status:'deferred',upgraded:false,reason:'explicit_rust_migration_required'};
 const official=latest?null:await githubReleaseIndex();
 const version=latest?await latest():official.version;
 if(compareVersions(version,selected.version)<=0)return {status:'current',upgraded:false,version:selected.version};
 const metadata=official||(await index(version));
 const staged=await download(metadata,version,{home});
 const next=await candidate(staged.path,staged.sha256);
 const before=await requestFn({op:'ping'},false);
 if(before.session_count!==0||(await requestFn({op:'queue-list'},false)).items.length)return {status:'deferred',upgraded:false,reason:'daemon_busy',latest:version};
 const result=await switchEngine(next,{request:requestFn,nodeEntry:null});
 if(result.rolled_back)return {status:'rolled_back',upgraded:false,...result};
 const control=installControlPlane(next,{home,apply});
 return {status:'upgraded',upgraded:true,from:selected.version,to:next.version,...result,...control};
}
