import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {acquireMaintenanceLock} from './maintenance-lock.mjs';

export const DEFAULT_PROFILE='default';
export const sharedConfigRoot=()=>path.resolve(process.env.WEBHELM_CONFIG_ROOT||path.join(os.homedir(),'.config/webhelm'));
export const sharedLocalRoot=()=>path.resolve(process.env.WEBHELM_LOCAL_ROOT||path.join(os.homedir(),'.local/webhelm'));
export function profileName(name){
 if(typeof name!=='string'||!(/^[a-z][a-z0-9-]{0,19}$/).test(name))throw Error('Profile name must be 1–20 lowercase letters, digits or hyphens, starting with a letter');
 return name;
}
export const profileRoot=(name,root=sharedConfigRoot())=>name===DEFAULT_PROFILE?root:path.join(root,'profiles',profileName(name));
export function profileLayout(name){
 profileName(name);
 const config=profileRoot(name),local=profileRoot(name,sharedLocalRoot());
 if(name!==DEFAULT_PROFILE&&process.platform!=='win32'&&Buffer.byteLength(path.join(config,'runtime/session-node.sock'))>=104)
   throw Error('Profile path exceeds local IPC socket length; choose a shorter name');
 return {name,config,local,profile_dir:path.join(local,'chrome')};
}
function directory(file){
 const s=fs.lstatSync(file,{throwIfNoEntry:false});
 return !!s&&s.isDirectory()&&!s.isSymbolicLink();
}
export function requireProfile(name){
 const layout=profileLayout(name);
 if(name===DEFAULT_PROFILE)return layout;
 if(!directory(path.join(sharedConfigRoot(),'profiles'))||!directory(layout.config)||!directory(path.join(sharedLocalRoot(),'profiles'))||!directory(layout.local))
  throw Error('Unknown or invalid Profile: '+name+'; ask the user to create it in Extension Advance → Profiles');
 return layout;
}
export function createProfile(name){
 const layout=profileLayout(name);
 if(name===DEFAULT_PROFILE)throw Error('The default Profile is the existing Chrome; it cannot be recreated');
 for(const root of [sharedConfigRoot(),sharedLocalRoot()]){
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  const parent=path.join(root,'profiles');fs.mkdirSync(parent,{recursive:true,mode:0o700});
  if(!directory(parent))throw Error('Invalid Profile directory');
 }
 fs.mkdirSync(layout.config,{mode:0o700});
 try{fs.mkdirSync(layout.local,{mode:0o700});}
 catch(e){fs.rmdirSync(layout.config);throw e}
 return layout;
}
function ownerLive(file){
 try{
  const pid=Number(fs.readFileSync(file,'utf8'));
  if(!Number.isSafeInteger(pid)||pid<=1)return true; // Uncertain lock: fail closed.
  try{process.kill(pid,0);return true}catch(e){return e.code!=='ESRCH'}
 }catch(e){return e.code!=='ENOENT'}
}
function storedPort(file,key){
 try{
  const value=JSON.parse(fs.readFileSync(file,'utf8'))[key];
  return Number.isInteger(value)&&value>=1024&&value<=65535?value:null;
 }catch(e){if(e.code==='ENOENT')return null;throw e;}
}
export function listProfiles(){
 const dir=path.join(sharedConfigRoot(),'profiles');
 const names=directory(dir)?fs.readdirSync(dir,{withFileTypes:true}).filter(d=>d.isDirectory()&&/^[a-z][a-z0-9-]{0,19}$/.test(d.name)&&d.name!==DEFAULT_PROFILE).map(d=>d.name).sort():[];
 return [DEFAULT_PROFILE,...names].map(name=>{
  const layout=profileLayout(name);
  return {...layout,default:name===DEFAULT_PROFILE,
   cdp_port:storedPort(path.join(layout.config,'managed-chrome.json'),'port'),
   idle_port:storedPort(path.join(layout.config,'settings.json'),'idlePort'),
   daemon_lock_live:ownerLive(path.join(layout.config,'runtime/session-node.lock'))};
 });
}
export function reservedProfilePorts(except){
 return new Set(listProfiles().filter(p=>p.name!==except).flatMap(p=>[p.cdp_port??(p.default?9222:null),p.idle_port??(p.default?19481:null)]).filter(Boolean));
}
export function namedProfilesRunning(){return listProfiles().filter(p=>!p.default&&p.daemon_lock_live).map(p=>p.name)}
export function assertSharedMaintenanceAllowed(){
 const active=namedProfilesRunning();
 if(active.length)throw Error('Shared maintenance requires stopping named Profile runtimes: '+active.join(', ')+' (Chrome stays open)');
}
// Serialize new named worker startup with changes to shared code/runtime.
export function lockSharedMaintenance(){
 const unlock=acquireMaintenanceLock(path.join(sharedConfigRoot(),'shared-maintenance'));
 if(!unlock)throw Error('Shared maintenance or Profile startup in progress; retry');
 return unlock;
}
export async function withSharedMaintenance(fn){
 const unlock=lockSharedMaintenance();
 try{assertSharedMaintenanceAllowed();return await fn()}finally{unlock()}
}
// Process selection must happen before the Runtime's static imports read paths.
export function selectProfileArgs(args,env=process.env){
 let selected,remaining=[];
 for(let i=0;i<args.length;i++){
  const token=args[i];
  if(token==='--profile'||token.startsWith('--profile=')){
   if(selected!==undefined)throw Error('Specify --profile only once');
   selected=profileName(token==='--profile'?args[++i]:token.slice(10));
  }else remaining.push(token);
 }
 if(remaining[0]==='profile'&&['start','status','stop'].includes(remaining[1])&&remaining.length===3&&!remaining[2].startsWith('-')){
  if(selected!==undefined)throw Error('Specify Profile name only once');
  selected=profileName(remaining.pop());
 }
 const inherited=profileName(env.WEBHELM_PROFILE||DEFAULT_PROFILE);
 if(env.WEBHELM_HEALAGENT_SESSION_ID&&selected!==undefined&&selected!==inherited)throw Error('HealAgent cannot change Profile');
 const name=selected??inherited;
 requireProfile(name);
 if(name!==DEFAULT_PROFILE){
  const selection=path.join(sharedConfigRoot(),'engine-selection.json');
  if(fs.existsSync(path.join(sharedConfigRoot(),'engine-switch.lock'))||fs.existsSync(selection)&&JSON.parse(fs.readFileSync(selection,'utf8')).engine!=='node')
   throw Error('Named Profiles require the Node Runtime and no unresolved engine switch');
  if(env.WEBHELM_CDP_URL||env.BU_CDP_URL||env.WEBHELM_RUNTIME_DIR||env.WEBHELM_LOCK||env.WEBHELM_EXTENSION_HOME||(!env.WEBHELM_HEALAGENT_SESSION_ID&&env.WEBHELM_SOCKET))
   throw Error('Named Profiles cannot use external browser or Runtime overrides');
  env.WEBHELM_SOURCE_MODE='0';
 }
 env.WEBHELM_PROFILE=name;
 return remaining;
}
