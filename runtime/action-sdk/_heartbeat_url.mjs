// Keep Alive probes a protected route, not page text or DOM hydration.
// Always navigate, then allow client-side authentication redirects to settle.
export async function heartbeatByUrl(h, target, classify) {
  try {
    await h.goto_url(target);
    await h.wait_for_load?.(12000).catch(()=>{});
    const pause = h.sleep ? ms => h.sleep(ms) : ms => new Promise(resolve => setTimeout(resolve, ms));
    await pause(8000);
    const first = classify(await h.page_info());
    await pause(1000);
    const last = classify(await h.page_info());
    return {status: first === last ? last : 'unknown'};
  } catch {
    return {status:'unknown'};
  }
}
