// Local runtime preferences. Only trusted local configuration selects providers.
import {healagentCommand} from "./action-output.mjs";
import {readFileSync,writeFileSync,renameSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
function rawSettings(root){
  try{
    const settings=JSON.parse(readFileSync(join(root,'settings.json'),'utf8'));
    return settings&&typeof settings==='object'&&!Array.isArray(settings)?settings:{};
  }catch(e){if(e.code==='ENOENT'||e instanceof SyntaxError)return {};throw e}
}
export function readSettings(root){const raw=rawSettings(root);return {helpImproveActions:raw.helpImproveActions===true,healagent:healagentCommand(raw.healagent)}}
export function writeSettings(root,enabled){
  if(typeof enabled!=='boolean')throw Error('Expected boolean Help improve Actions setting');
  return patchSettings(root,{helpImproveActions:enabled});
}
export function writeHealagent(root,argv){
  if(argv!==null&&!Array.isArray(argv))throw Error("Expected HealAgent JSON argv array or null");
  return patchSettings(root,{healagent:healagentCommand(argv)});
}
function patchSettings(root,patch){
  const path=join(root,'settings.json'),temp=join(root,'.settings-'+randomUUID()+'.tmp');
  const settings={...rawSettings(root),...patch};
  try{
    writeFileSync(temp,JSON.stringify(settings,null,2)+'\n',{mode:0o600,flag:'wx'});
    renameSync(temp,path);
  }finally{rmSync(temp,{force:true})}
  return readSettings(root);
}

export function resolveHealagent(root,override,environment=process.env.WEBHELM_HEALAGENT){return healagentCommand(override??environment??rawSettings(root).healagent)}
