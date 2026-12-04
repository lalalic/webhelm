import vm from 'node:vm';
import {withinDeadline,SessionDeadlineError} from '../session-lifecycle.mjs';
export function initializeSessionContext(session, helpers, sessionId) {
  session.namespace={...helpers,helpers,session_id:sessionId};
  session.context=vm.createContext(session.namespace);
}

export function createSessionExecution({sessions}) {
function jsonSafe(value){try{JSON.stringify(value);return {value}}catch{return {value_repr:String(value)}}}
async function execute(req) {
  const s=sessions.get(req.session_id);
  if(!s || s.closing || s.poisoned)throw Error(`unknown session_id: ${req.session_id} (missing or closing)`);
  s.inFlight++;
  try {return await s.mutex.run(async()=>{
    if(s.closing || s.poisoned)throw Error('session closing or expired');
    s.last_used_at=Date.now();
    const logs=[],errors=[];
    const sandbox={...s.namespace};
    sandbox.console={log:(...x)=>logs.push(x.map(v=>typeof v==='string'?v:JSON.stringify(v)).join(' ')),error:(...x)=>errors.push(x.map(v=>typeof v==='string'?v:JSON.stringify(v)).join(' ')),warn:(...x)=>errors.push(x.map(v=>typeof v==='string'?v:JSON.stringify(v)).join(' '))};
    s.context=vm.createContext(sandbox);
    try {
      let source=String(req.code||'').replace(/(^|\n)\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g,'$1globalThis.$2 =');
      const lines=source.trimEnd().split('\n');
      const last=lines.at(-1)?.trim()||'';
      if(last&&!last.endsWith(';')&&!/^(return|throw|if|for|while|function|class|\}|\/\/)/.test(last))lines[lines.length-1]=`return (${last})`;
      source=lines.join('\n');
      const script=new vm.Script(`(async()=>{${source}\n})()`,{filename:'<webhelm-session>'});
      const timeoutMs=Math.max(30,Math.min(30000,Number(process.env.WEBHELM_SESSION_EXEC_TIMEOUT_MS)||30000));
      const result=await withinDeadline(
        Promise.resolve().then(()=>script.runInContext(s.context,{timeout:timeoutMs})),timeoutMs,'Session exec');
      if(s.poisoned)throw Error('Session expired during execution');
      Object.assign(s.namespace,sandbox);
      const out={session_id:s.session_id,workspace:s.workspace,target_id:s.targetId,ok:true,stdout:logs.join('\n'),stderr:errors.join('\n')};
      if(result!==undefined)Object.assign(out,jsonSafe(result));
      return out;
    }catch(e){if(e instanceof SessionDeadlineError || (e?.message||'').includes('Script execution timed out'))s.poisoned=true;return {session_id:s.session_id,workspace:s.workspace,target_id:s.targetId,ok:false,stdout:logs.join('\n'),stderr:errors.join('\n'),error:`${e.name}: ${e.message}`}}
  });} finally {s.inFlight--;s.last_used_at=Date.now();}
}


return {execute};
}
