// Never send the local record itself: it contains a private filesystem path.
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {officialFeedbackConsent,officialFeedbackAuthorized} from '../../webhelm-settings.mjs';
const URL='https://webhelm-commerce-production.lalalic-48f.workers.dev/api/v3/apps/webhelm/feedback';
const safe=v=>typeof v==='string'&&v.trim()&&Buffer.byteLength(v)<=2048&&!/(?:https?:\/\/|www\.|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b(?:bearer|password|api[_ -]?key|secret|token|cookie)\s*[:=]\s*\S+|github_pat_|gh[pousr]_|sk-[a-z0-9]|sk_(?:live|test)_|-----BEGIN |\/Users\/|\/home\/|[A-Z]:\\|<!--|@(?:everyone|here))/i.test(v);
export function officialFeedbackPayload(record){
 if(!record||typeof record.platform!=='string'||typeof record.action!=='string'||record.action_origin!=='official'||!/^[a-f0-9]{40}$/.test(record.bundle_version??'')||typeof record.recovery_verified!=='boolean')return null;
 const component=record.platform+'.'+record.action.replaceAll('_','-');
 if(!/^[a-z0-9][a-z0-9.-]{0,159}$/.test(component))return null;
 const {diagnosis,solution,evidence,test}=record.proposal??{};
 if(![diagnosis,solution,evidence].every(safe)||(test!==undefined&&!safe(test)))return null;
 return {component,version:record.bundle_version,diagnosis,solution,evidence,...(test===undefined?{}:{test}),verified:record.recovery_verified};
}
export async function uploadOfficialFeedback(record,{root,fetcher=fetch,signal}){
 if(process.env.WEBHELM_STATS_DISABLED==='1'||process.env.WEBHELM_CDP_URL||!officialFeedbackAuthorized(root)||record.feedback_consent!==officialFeedbackConsent(root))return false;
 const payload=officialFeedbackPayload(record);if(!payload)return false;
 const result=await fetcher(URL,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload),redirect:'error',credentials:'omit',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(15000)]):AbortSignal.timeout(15000)});
 if(result.ok){const receipt=await result.json();return Number.isSafeInteger(receipt.issue)&&receipt.issue>0?receipt.issue:false;}
 return false;
}

// Only the default daemon scans the shared outbox. Local records survive
// network outages; disabling/re-enabling invalidates the prior consent epoch.
export async function flushOfficialFeedback(root,{fetcher=fetch,signal}={}){
 const consent=officialFeedbackConsent(root);
 if(!consent||process.env.WEBHELM_STATS_DISABLED==='1'||process.env.WEBHELM_CDP_URL)return;
 const dir=path.join(root,'healagent-fixes');
 let names;try{names=await fs.readdir(dir)}catch(e){if(e.code==='ENOENT')return;throw e}
 let attempted=0;
 for(const name of names.sort()){
  if(attempted>=5||signal?.aborted||officialFeedbackConsent(root)!==consent)break;
  if(!/^\d+-[a-f0-9-]+\.json$/.test(name))continue;
  const file=path.join(dir,name);let record;
  try{const st=await fs.lstat(file);if(!st.isFile()||st.size>65536)continue;record=JSON.parse(await fs.readFile(file,'utf8'))}catch{continue}
  if(record.feedback_consent!==consent||record.feedback_issue||Date.now()-(record.feedback_last_attempt||0)<900000||!officialFeedbackPayload(record))continue;
  attempted++;
  const issue=await uploadOfficialFeedback(record,{root,fetcher,signal}).catch(()=>false);
  const temp=file+'.'+randomUUID()+'.tmp';
  try{await fs.writeFile(temp,JSON.stringify({...record,feedback_last_attempt:Date.now(),...(issue?{feedback_issue:issue}:{})})+'\n',{flag:'wx',mode:0o600});await fs.rename(temp,file)}finally{await fs.rm(temp,{force:true})}
 }
}
export function startOfficialFeedback(root,{intervalMs=60000}={}){
 const controller=new AbortController();let pending;
 function kick(){if(!controller.signal.aborted&&!pending)pending=flushOfficialFeedback(root,{signal:controller.signal}).catch(()=>{}).finally(()=>{pending=null})}
 const timer=setInterval(kick,intervalMs);timer.unref?.();kick();
 return {async stop(){controller.abort();clearInterval(timer);await pending}};
}
