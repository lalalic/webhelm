// Real browser CDP screenshots on an owned, background WebHelm Session.
// Page.startScreencast may freeze or stay blank while its Tab is inactive:
// polling Page.captureScreenshot is read-only and never changes tab focus.
export function startOffscreenScreenshotPolling({
  capture, onFrame, onError, intervalMs=270, maxConsecutiveErrors=3,
}) {
  if(typeof capture!=='function'||typeof onFrame!=='function')throw Error('Screenshot poller requires an actual CDP capture method and frame sink');
  let active=true, timer=null, failures=0, frames=0, lastError=null;
  const delay=Math.max(10,Math.min(30000,Number(intervalMs)||270));
  const tick=async()=>{
    if(!active)return;
    const started=Date.now();
    try {
      const raw=await capture();
      if(!active)return;
      if(typeof raw?.data!=='string'||!raw.data.length)throw Error('CDP screenshot returned no image');
      onFrame(raw);
      frames++;
      failures=0;
      lastError=null;
    }catch(error){
      if(!active)return;
      failures++;
      lastError=error;
      if(failures>=maxConsecutiveErrors){
        active=false;
        onError?.(new Error('Actual background CDP screenshots repeatedly failed: '+error.message));
        return;
      }
    }finally{
      if(active)timer=setTimeout(tick,Math.max(10,delay-(Date.now()-started)));
    }
  };
  timer=setTimeout(tick,delay);
  return {
    stop(){active=false;if(timer)clearTimeout(timer);timer=null;},
    get stats(){return {active,frames,consecutive_errors:failures,
      last_error:lastError?.message||null,source:'Page.captureScreenshot',focus_changed:false};},
  };
}
