// Local runtime preferences. No remote reporting or executable config.
import {readFileSync,writeFileSync,renameSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
function rawSettings(root){
  try{
    const settings=JSON.parse(readFileSync(join(root,'settings.json'),'utf8'));
    return settings&&typeof settings==='object'&&!Array.isArray(settings)?settings:{};
  }catch(e){if(e.code==='ENOENT'||e instanceof SyntaxError)return {};throw e}
}
export function readSettings(root){return {helpImproveActions:rawSettings(root).helpImproveActions===true}}
export function writeSettings(root,enabled){
  if(typeof enabled!=='boolean')throw Error('Expected boolean Help improve Actions setting');
  const path=join(root,'settings.json'),temp=join(root,'.settings-'+randomUUID()+'.tmp');
  const settings={...rawSettings(root),helpImproveActions:enabled};
  try{
    writeFileSync(temp,JSON.stringify(settings,null,2)+'\n',{mode:0o600,flag:'wx'});
    renameSync(temp,path);
  }finally{rmSync(temp,{force:true})}
  return readSettings(root);
}
