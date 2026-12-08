// Local runtime preferences. Only trusted local configuration selects providers.
import {displayCommand,healagentPresets} from "./healagent-template.mjs";
import {healagentCommand} from "./action-output.mjs";
import {readFileSync,writeFileSync,renameSync,rmSync,mkdirSync,openSync,closeSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {randomUUID} from 'node:crypto';
export function rawSettings(root){
  try{
    const file=join(root,'settings.json');
    const stat=lstatSync(file);
    if(!stat.isFile()||stat.size>65536)throw Error('Invalid settings.json');
    const settings=JSON.parse(readFileSync(file,'utf8'));
    if(!settings||typeof settings!=='object'||Array.isArray(settings))throw Error('Invalid settings.json');
    return settings;
  }catch(e){if(e.code==='ENOENT')return {};throw e}
}
export function readSettings(root){const raw=rawSettings(root);return {helpImproveActions:raw.helpImproveActions===true,healagent:healagentCommand(raw.healagent)}}
export function officialFeedbackConsent(root){const raw=rawSettings(root);return raw.helpImproveActions===true&&raw.officialFeedbackAuthorized===true&&typeof raw.feedbackConsentId==='string'?raw.feedbackConsentId:null}
export function officialFeedbackAuthorized(root){return officialFeedbackConsent(root)!==null}
export function writeSettings(root,enabled){
  if(typeof enabled!=='boolean')throw Error('Expected boolean Help improve Actions setting');
  return patchSettings(root,current=>({helpImproveActions:enabled,officialFeedbackAuthorized:enabled,feedbackConsentId:enabled?(current.helpImproveActions&&current.officialFeedbackAuthorized&&current.feedbackConsentId||randomUUID()):null}));
}
export function writeHealagent(root,argv){
  if(argv!==null&&!Array.isArray(argv)&&(typeof argv!=="object"||argv===undefined))throw Error("Expected HealAgent template configuration, argv array or null");
  return patchSettings(root,{healagent:healagentCommand(argv)});
}
export function patchSettings(root,patch){
  const path=join(root,'settings.json'),temp=join(root,'.settings-'+randomUUID()+'.tmp');
  mkdirSync(root,{recursive:true,mode:0o700});
  const lock=join(root,'settings.lock'),fd=openSync(lock,'wx',0o600);
  try{
    const current=rawSettings(root);
    const settings={...current,...(typeof patch==='function'?patch(current):patch)};
    writeFileSync(temp,JSON.stringify(settings,null,2)+'\n',{mode:0o600,flag:'wx'});
    renameSync(temp,path);
  }finally{try{rmSync(temp,{force:true})}finally{closeSync(fd);rmSync(lock,{force:true})}}
  return readSettings(root);
}

export function resolveHealagent(root,override,environment=process.env.WEBHELM_HEALAGENT){return healagentCommand(override??environment??rawSettings(root).healagent)}

export function setupView(settings){
 return {...settings,healagentPresets,healagentTemplateExample:'my-agent --system-prompt "{system_prompt}" --prompt "{user_prompt}"',healagentDisplay:Array.isArray(settings.healagent)?displayCommand(settings.healagent):settings.healagent?.template??"",healagentExample:[process.execPath,join(homedir(),'.agents','skills','webhelm','scripts','healagent-codex.mjs')]};
}
