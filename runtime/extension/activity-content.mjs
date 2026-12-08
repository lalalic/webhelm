// Only the active ChatGPT thread needs a trusted DOM gesture to identify
// the conversation for a delayed Design Mode request. Never read event data.
let lastSent=0;
function touched(event) {
  if(!event.isTrusted || document.visibilityState!=='visible' || !document.hasFocus())return;
  const now=Date.now();
  if(now-lastSent<4000)return;
  lastSent=now;
  try { void chrome.runtime.sendMessage({method:'webhelm.activity.touch'}).catch(()=>{}); }
  catch { /* Extension may have reloaded */ }
}
for(const type of ['keydown','pointerdown','touchstart'])
  document.addEventListener(type,touched,{capture:true,passive:true});
