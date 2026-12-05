// Both Core implementations use settings.json as the durable configuration.
// Chrome storage is only a mirror of the origin associated with its Profile.
import {rawSettings,patchSettings} from './webhelm-settings.mjs';
import {validIdleOrigin} from './extension/idle-bridge.mjs';
import {CONFIG_ROOT} from './config-paths.mjs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

export const LEGACY_IDLE_PORT=19481;
function check(port){
 if(!Number.isInteger(port)||port<1024||port>65535)throw Error('idlePort must be an integer between 1024 and 65535');
 return port;
}
export function readIdlePort(root=CONFIG_ROOT){
 const value=rawSettings(root).idlePort;
 return value===undefined?null:check(value);
}
export function rememberIdlePort(root,port){
 check(port);
 if(readIdlePort(root)===port)return port;
 patchSettings(root,current=>{
  if(current.idlePort!==undefined&&check(current.idlePort)!==port)
   throw Error('Idle port already configured; refusing to change origin');
  return {idlePort:port};
 });
 return port;
}
export function idleOrigin(port){return 'http://127.0.0.1:'+check(port);}
export function selectIdlePort(root,{origin=null,dynamic=false}={}){
 if(typeof dynamic!=='boolean')throw Error('Invalid Idle capability');
 if(origin!==null&&!validIdleOrigin(origin))throw Error('Invalid saved Profile Idle origin');
 const saved=origin===null?null:Number(new URL(origin).port);
 const configured=readIdlePort(root);
 if(configured!==null&&saved!==null&&configured!==saved)throw Error('Configured Idle port disagrees with Chrome Profile; refusing to change origin');
 const port=configured??saved??(dynamic?0:LEGACY_IDLE_PORT);
 if(!dynamic&&port!==LEGACY_IDLE_PORT)throw Error('Installed Extension requires legacy Idle port; upgrade Extension first');
 return port;
}
// Works with the previous Extension: unknown RPC falls back to its original
// storage key. No tab creation, navigation, or reload occurs.
export const IDLE_STATUS_EXPRESSION=`(async()=>{const r=await globalThis.browserWorkspaceManagerRpc({method:'workspace.idle.status',args:{}});if(r?.ok&&r.result?.dynamic===true)return r.result;const d=await chrome.storage.local.get('webhelm.idle-origin.v1');return {dynamic:false,origin:d['webhelm.idle-origin.v1']??null};})()`;
export function configureIdleExpression(origin){
 if(!validIdleOrigin(origin))throw Error('Invalid Idle origin');
 return `globalThis.browserWorkspaceManagerRpc({method:'workspace.idle.configure',args:{origin:${JSON.stringify(origin)}}})`;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const [op,root,value]=process.argv.slice(2);
 if(!path.isAbsolute(root||''))throw Error('Absolute configuration root required');
 if(op==='select')console.log(selectIdlePort(root,JSON.parse(value)));
 else if(op==='remember')console.log(rememberIdlePort(root,Number(value)));
 else throw Error('Unknown Idle configuration operation');
}
