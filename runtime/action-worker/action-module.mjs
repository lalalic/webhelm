import fs from 'node:fs';
import {pathToFileURL} from 'node:url';

// The Core resolves and validates the manifest. The worker loads only the
// exact selected file; its cache is scoped to this Session.
export async function executeActionModule({file,platform,action,helpers,config,log,verify=false,candidate}) {
  const module=await import(pathToFileURL(file).href+'?mtime='+fs.statSync(file).mtimeMs);
  const runner=verify?module.verify:(module.run||module.default);
  if(typeof runner!=='function')throw Error('Node action does not export a '+(verify?'verify':'run')+' function: '+platform+'/'+action);
  if(!verify&&helpers.ai?.healagent&&typeof module.verify!=='function')
    helpers.ai.healagent=async()=>{throw Error('HealAgent requires an Action verify() export');};
  return runner({helpers,config,log,...(verify?{result:candidate}:{})});
}
