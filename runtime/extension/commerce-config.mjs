import {persistentIdlePage,idleRemote} from "./idle-bridge.mjs";
// The production API is independent from the legacy test service.
// Live billing is enabled only after separately verified production setup.
export const BASE="https://webhelm-commerce-production.lalalic-48f.workers.dev";
export const LEGACY_BASE="https://webhelm-commerce-v2-staging.lalalic-48f.workers.dev";
export const LIVE_RECEIPT_PUBLIC_KEY="7bDZbCZnk5qrNScnknMDhEtLKrHDnZthj9Pnm2mvW2I="; // Independent production receipt verification key.
export const LIVE_PAYMENTS_CONFIGURED=typeof LIVE_RECEIPT_PUBLIC_KEY==="string"&&LIVE_RECEIPT_PUBLIC_KEY.length>0;
export function productionBilling(data){
 return LIVE_PAYMENTS_CONFIGURED&&data?.environment==="production"&&data?.paymentMode==="live"&&data?.billingEnabled===true;
}
export async function api(route,body,token){return request(BASE+"/api/v2/"+route,body,token)}
export async function ads(route,body){return request(BASE+"/api/v3/apps/webhelm/ads/"+route,body)}
export async function publicStats(){return request(BASE+"/api/v3/apps/webhelm/stats")}
async function request(url,body,token){
 if(persistentIdlePage())return idleRemote(url,body,token);
 const r=await fetch(url,{method:body===undefined?"GET":"POST",credentials:"omit",redirect:"error",referrerPolicy:"no-referrer",signal:AbortSignal.timeout(15000),headers:{...(body===undefined?{}:{"content-type":"application/json"}),...(token?{authorization:"Bearer "+token}:{})},body:body===undefined?undefined:JSON.stringify(body)});
 const d=await r.json();if(!r.ok)throw Error(d.error||"Service unavailable");return d;
}
