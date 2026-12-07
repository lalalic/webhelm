import {isChatThread} from './design-mode.mjs';

export const ACTIVITY_KEY = 'webhelm.browser-activity.v1';
const threadId = url => {
  if(!isChatThread(url))return null;
  return new URL(url).pathname.split('/').filter(Boolean).at(-1);
};

// Browser-wide signal from real, focused gestures, not current ChatGPT tab.
// Never record the content of a click, keystroke, scroll or site URL.
export function createActivityFootprint(chromeApi, now=()=>Date.now(), sessionTab=async()=>false) {
  async function record(sender) {
    const tab=sender?.tab;
    if(sender?.id!==chromeApi.runtime.id || sender.frameId!==0 || !tab?.active ||
       typeof tab.url!=='string' || !/^https?:\/\//.test(tab.url) || await sessionTab(tab))return false;
    const win=await chromeApi.windows.get(tab.windowId).catch(()=>null);
    if(!win?.focused)return false;
    const at=now();
    const previous=(await chromeApi.storage.session.get(ACTIVITY_KEY))[ACTIVITY_KEY]||{};
    if(Number.isSafeInteger(previous.last_activity_at)&&at-previous.last_activity_at<2000)return true;
    const chat=threadId(tab.url);
    await chromeApi.storage.session.set({[ACTIVITY_KEY]:{
      last_activity_at:at,
      last_chatgpt_at:chat?at:previous.last_chatgpt_at??null,
      last_chatgpt_thread_id:chat||previous.last_chatgpt_thread_id||null,
      last_chatgpt_tab_id:chat?tab.id:previous.last_chatgpt_tab_id??null,
    }});
    return true;
  }

  async function snapshot() {
    const win=await chromeApi.windows.getLastFocused({windowTypes:['normal']}).catch(()=>null);
    const focused=win?.focused===true;
    const tabs=focused?await chromeApi.tabs.query({windowId:win.id,active:true}).catch(()=>[]):[];
    const chat=tabs.find(tab=>isChatThread(tab.url))||null;
    const saved=(await chromeApi.storage.session.get(ACTIVITY_KEY))[ACTIVITY_KEY]||{};
    const validTime=t=>Number.isSafeInteger(t)&&t>0&&t<=now()?t:null;
    return {
      schema:1,
      window_focused:focused,
      active_chatgpt:Boolean(chat),
      last_activity_at:validTime(saved.last_activity_at),
      last_chatgpt_at:validTime(saved.last_chatgpt_at),
      design_supported:typeof chromeApi.tabs.createSplit==='function',
    };
  }
  return {record,snapshot};
}
