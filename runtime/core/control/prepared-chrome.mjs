import {CLI_WORKSPACE} from '../../config-paths.mjs';
// The replacement must prove it can reuse the incumbent browser before
// the engine selector releases the activation fence. Never create a Group.
export async function verifyPreparedChrome({connectBrowser,extensionCall,chrome}){
  await connectBrowser();
  const state=await extensionCall(null,'workspace.status',{name:CLI_WORKSPACE});
  if(!state?.initialized||!state.physicalTabs)throw Error('Prepared engine activation cannot create Workspace or Tabs');
  return {managed_chrome_pid:chrome().pid,group_id:state.groupId,physical_tabs:state.physicalTabs};
}
