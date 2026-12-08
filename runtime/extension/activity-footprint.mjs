import {isChatThread} from './design-mode.mjs';

export const ACTIVITY_KEY = 'webhelm.browser-activity.v1';
const CHAT_TOUCH_THROTTLE_MS = 2000;
const BROWSER_SAMPLE_THROTTLE_MS = 15_000;
const threadId = url => isChatThread(url)
  ? new URL(url).pathname.split('/').filter(Boolean).at(-1) : null;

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

  async function record(sender) {
    const tab=sender?.tab;
    if(sender?.id!==chromeApi.runtime.id || sender.frameId!==0 ||
       !tab?.active || !isChatThread(tab.url) || await isManaged(tab))return false;
    const window=await chromeApi.windows.get(tab.windowId).catch(()=>null);
    if(!window?.focused)return false;
    const previous=await read(),at=now();
    if(Number.isSafeInteger(previous.last_chatgpt_at)&&
       at-previous.last_chatgpt_at<CHAT_TOUCH_THROTTLE_MS)return true;
    await save({...previous,
      last_activity_at:at,
      last_chatgpt_at:at,
      last_chatgpt_thread_id:threadId(tab.url),
      last_chatgpt_tab_id:tab.id,
    });
    return true;
  }

  async function snapshot() {
    const at=now();
    const win=await chromeApi.windows.getLastFocused({windowTypes:['normal']}).catch(()=>null);
    const focused=win?.focused===true;
    const tabs=focused?await chromeApi.tabs.query({windowId:win.id,active:true}).catch(()=>[]):[];
    const tab=tabs[0]||null;
    const allowed=Boolean(tab && !(await isManaged(tab)));
    const chat=allowed && isChatThread(tab.url);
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
      active_chatgpt:Boolean(chat),
      last_activity_at:validTime(saved.last_activity_at),
      last_chatgpt_at:validTime(saved.last_chatgpt_at),
      design_supported:typeof chromeApi.tabs.createSplit==='function',
    };
  }
  return {record,snapshot};
}
