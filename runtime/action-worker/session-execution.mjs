import vm from 'node:vm';

// Only the worker owns this VM namespace. Recreate the context for each
// execution and commit declarations on success, matching the 1.x contract.
function jsonSafe(value){
  try{
    const json=JSON.stringify(value);
    return json===undefined?{}:{value:JSON.parse(json)};
  }catch{return {value_repr:String(value)};}
}
export function createVmExecution({helpers,sessionId,log}) {
  const namespace={...helpers,helpers,session_id:sessionId};
  vm.createContext(namespace);
  return async ({code,timeout})=>{
    const sandbox={...namespace};
    const write=stream=>(...items)=>log(stream,items.map(v=>typeof v==='string'?v:JSON.stringify(v)).join(' '));
    sandbox.console={log:write('stdout'),error:write('stderr'),warn:write('stderr')};
    const context=vm.createContext(sandbox);
    let source=String(code||'').replace(/(^|\n)\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g,'$1globalThis.$2 =');
    const lines=source.trimEnd().split('\n');
    const last=lines.at(-1)?.trim()||'';
    if(last&&!last.endsWith(';')&&!/^(return|throw|if|for|while|function|class|\}|\/\/)/.test(last))
      lines[lines.length-1]='return ('+last+')';
    source=lines.join('\n');
    const script=new vm.Script('(async()=>{'+source+'\n})()',{filename:'<webhelm-session>'});
    // Core's independent deadline also covers unresolved async Promises.
    const result=await script.runInContext(context,{timeout});
    Object.assign(namespace,sandbox);
    return result===undefined?{}:jsonSafe(result);
  };
}
