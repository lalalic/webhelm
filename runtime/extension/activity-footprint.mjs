// Browser-wide activity is platform-neutral. The Agent, not the Extension,
// identifies its own web-chat tab before requesting a Design Mode binding.
export const ACTIVITY_KEY = 'webhelm.browser-activity.v1';
const BROWSER_SAMPLE_THROTTLE_MS = 15_000;

// A managed group is excluded in its entirety, including unleased, idle
// and Design Mode companion tabs. Use Chrome's actual group ID and verified
// configured workspace, not an untrusted URL or title alone.
export async function isManagedActivityTab(tab, manager, chromeApi) {
  if(manager.isOwnedTab(tab) || manager.designCompanionTabIds.has(tab.id) ||
     manager.designActiveGroupIds.has(tab.groupId))return true;
  if(!Number.isSafeInteger(tab.groupId)||tab.groupId<0)return false;
  const group=await chromeApi.tabGroups.get(tab.groupId).catch(()=>null);
  return Boolean(group?.title && (await manager.configuredWorkspace(group.title)).entry);
}

// Chrome handles browser-wide idle detection itself; the only DOM observer
// remaining is restricted to ChatGPT to remember the user's exact prior tab.
export function createActivityFootprint(chromeApi, now=()=>Date.now(), isManaged=async()=>false) {
  let lastIdleProbeAt=0;
  const read = async()=>(await chromeApi.storage.session.get(ACTIVITY_KEY))[ACTIVITY_KEY]||{};
  const save = value=>chromeApi.storage.session.set({[ACTIVITY_KEY]:value});

  async function snapshot() {
    const at=now();
    const win=await chromeApi.windows.getLastFocused({windowTypes:['normal']}).catch(()=>null);
    const focused=win?.focused===true;
    const tabs=focused?await chromeApi.tabs.query({windowId:win.id,active:true}).catch(()=>[]):[];
    const tab=tabs[0]||null;
    const allowed=Boolean(tab && !(await isManaged(tab)));
    let saved=await read();
    // Native idle state reflects actual OS input (including typing in a
    // non-ChatGPT tab). No all-site event listeners or independent timer.
    // Group membership gates activity even if an agent activates its tab.
    if(focused&&allowed&&typeof chromeApi.idle?.queryState==='function'&&
       at-lastIdleProbeAt>=BROWSER_SAMPLE_THROTTLE_MS){
      lastIdleProbeAt=at;
      const idle=await chromeApi.idle.queryState(15).catch(()=>null);
      if(idle==='active'){
        saved={...saved,last_activity_at:at};
        await save(saved);
      }
    }
    const validTime=t=>Number.isSafeInteger(t)&&t>0&&t<=at?t:null;
    return {
      schema:1,
      window_focused:focused&&allowed,
      active_chatgpt:false, // legacy footprint schema field; no platform inference
      last_activity_at:validTime(saved.last_activity_at),
      last_chatgpt_at:null, // legacy field; source identity belongs to the Agent
      design_supported:typeof chromeApi.tabs.createSplit==='function',
    };
  }
  return {snapshot};
}
