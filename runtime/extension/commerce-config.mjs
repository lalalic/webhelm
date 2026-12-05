import {persistentIdlePage,idleRemote} from "./idle-bridge.mjs";
// This is an explicit development candidate, not a production billing release.
export const BASE="https://webhelm-commerce-v2-staging.lalalic-48f.workers.dev";
export async function api(route,body,token){return request(BASE+"/api/v2/"+route,body,token)}
export async function ads(route,body){return request(BASE+"/api/v3/apps/webhelm/ads/"+route,body)}
export async function publicStats(){return request(BASE+"/api/v3/apps/webhelm/stats")}
async function request(url,body,token){
 if(persistentIdlePage())return idleRemote(url,body,token);
 const r=await fetch(url,{method:body===undefined?"GET":"POST",credentials:"omit",redirect:"error",referrerPolicy:"no-referrer",signal:AbortSignal.timeout(15000),headers:{...(body===undefined?{}:{"content-type":"application/json"}),...(token?{authorization:"Bearer "+token}:{})},body:body===undefined?undefined:JSON.stringify(body)});
 const d=await r.json();if(!r.ok)throw Error(d.error||"Service unavailable");return d;
}
