// The HTTP Idle page may message ONLY the known installed WebHelm Extension.
// Normal extension-origin pages continue using the internal message channel.
const ORIGIN = "http://127.0.0.1:19481";
const EXT_ID = "kkkpgmhpoeceojalkpfdidffdfnlgdog";
export function persistentIdlePage() {
  return globalThis.location?.origin === ORIGIN;
}
export async function idleMessage(method,args={}) {
  const runtime = globalThis.chrome?.runtime;
  if (!runtime?.sendMessage) throw Error("WebHelm Extension unavailable");
  return persistentIdlePage()
    ? runtime.sendMessage(EXT_ID,{method,args})
    : runtime.sendMessage({method,args});
}
export async function idleRemote(url,body,token) {
  const path = new URL(url).pathname;
  const reply = await idleMessage("idle.remote",{path,body,token});
  if (!reply?.ok) throw Error(reply?.error?.message || "Service unavailable");
  return reply.result;
}
