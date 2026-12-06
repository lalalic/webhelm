// First installation only. A version update, worker wakeup, browser restart,
// or Runtime handoff must never open a welcome tab or change focus.
export const WELCOME_KEY='webhelm.welcome.shown.v1';
let opening;
export function showFirstWelcome(api,details){
 if(details?.reason!=='install')return Promise.resolve(false);
 if(opening)return opening;
 opening=(async()=>{
  const state=await api.storage.local.get(WELCOME_KEY);
  if(state[WELCOME_KEY])return false;
  // Mark before opening: duplicate install notifications cannot create tabs.
  await api.storage.local.set({[WELCOME_KEY]:true});
  const url=api.runtime.getURL('welcome.html');
  const active=(await api.tabs.query({active:true,lastFocusedWindow:true}))[0];
  // Reuse only the untouched startup blank, and never navigate a user's tab.
  const blank=active&&active.groupId===-1&&!active.pinned&&
    ['about:blank','chrome://newtab/','chrome://new-tab-page/'].includes(active.pendingUrl||active.url);
  if(blank)await api.tabs.update(active.id,{url});
  else await api.tabs.create({url,active:!active});
  return true;
 })().finally(()=>{opening=undefined});
 return opening;
}
