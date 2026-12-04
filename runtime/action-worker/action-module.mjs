import fs from 'node:fs';
import {pathToFileURL} from 'node:url';

// The Core resolves and validates the manifest. The worker loads only the
// exact selected file; its cache is scoped to this Session.
export async function executeActionModule({file,platform,action,helpers,config,log}) {
  const module=await import(pathToFileURL(file).href+'?mtime='+fs.statSync(file).mtimeMs);
  const runner=module.run||module.default;
  if(typeof runner!=='function')throw Error('Node action does not export a run function: '+platform+'/'+action);
  return runner({helpers,config,log});
}
