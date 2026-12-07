import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {composePrompts,expandTemplate} from '../../healagent-template.mjs';
import {fileURLToPath} from 'node:url';
import {validateOutput} from '../../action-output.mjs';
import {readSettings} from '../../webhelm-settings.mjs';
import {SHARED_CONFIG_ROOT,RUNTIME_DIR} from '../../config-paths.mjs';
import {ipcEndpoint} from '../ipc/transport.mjs';
import {saveFixProposal} from './healagent-fixes.mjs';

const CLI=fileURLToPath(new URL('../../../bin/webhelm.mjs',import.meta.url));
const LIMIT=1_000_000;
export async function invokeProvider(argv,payload,dir,improve,timeout=150000){
  const template=!Array.isArray(argv);
  const input=JSON.stringify(payload);
  if(template)argv=expandTemplate(argv,composePrompts(argv,payload));
  if(Buffer.byteLength(input)>LIMIT)throw Error('HealAgent context too large');
  const env={...process.env,WEBHELM_HEALAGENT_CONTEXT_DIR:dir,WEBHELM_HEALAGENT_SESSION_ID:payload.session_id,
    WEBHELM_HEALAGENT_CLI:CLI,WEBHELM_SOCKET:ipcEndpoint(process.env.WEBHELM_RUNTIME_DIR||RUNTIME_DIR)};
  delete env.WEBHELM_HEALAGENT;delete env.WEBHELM_HEALAGENT_FIX_FILE;delete env.WEBHELM_HEALAGENT_TOKEN;
  if(improve)env.WEBHELM_HEALAGENT_FIX_FILE=path.join(dir,'fix-proposal.json');
  const grouped=process.platform!=='win32';
  return new Promise((resolve,reject)=>{
    const child=spawn(argv[0],argv.slice(1),{env,stdio:['pipe','pipe','pipe'],shell:false,detached:grouped});
    let chunks=[],size=0,settled=false;
    function finish(error,value){
      if(settled)return;settled=true;clearTimeout(timer);
      try{if(grouped&&child.pid)process.kill(-child.pid,'SIGKILL');else if(child.exitCode===null)child.kill('SIGKILL');}catch{}
      if(error)reject(error);else resolve(value);
    }
    const timer=setTimeout(()=>finish(Error('HealAgent deadline exceeded')),timeout);
    child.on('error',e=>finish(Error('HealAgent launch: '+e.message)));
    child.stdout.on('data',chunk=>{size+=chunk.length;if(size>LIMIT)finish(Error('HealAgent output too large'));else chunks.push(chunk);});
    child.stderr.resume();
    child.stdin.on('error',e=>{if(!template||e.code!=='EPIPE')finish(Error('HealAgent input failed: '+e.message));});
    child.on('close',code=>{
      if(code!==0)return finish(Error('HealAgent exited '+code));
      try{
        const text=Buffer.concat(chunks).toString('utf8').trim();
        const fenced=template&&text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
        finish(null,JSON.parse(fenced?fenced[1]:text));
      }
      catch{finish(Error('HealAgent must return a single JSON result'));}
    });
    child.stdin.end(template?undefined:input);
  });
}
export function prepareHeal(session){
  if(session.healing||session.closing||session.poisoned||session.inFlight!==1||session.pendingEffects||!session.targetId)
    throw Error('Session has competing activity or unfinished effects; HealAgent refused');
  session.healing='provider';
  return {target:session.targetId,tabs:[...(session.targets||[])]};
}
function assertReady(session,lease){
  if(session.closing||session.poisoned||session.inFlight!==1||session.pendingEffects||
    session.targetId!==lease.target||session.targets.size!==lease.tabs.length||lease.tabs.some(t=>!session.targets.has(t)))
    throw Error('HealAgent changed the target or left concurrent operations/effects');
}
export async function recoverAction({session,lease,req,providerArgv,resolved,metadata,logs,billingReservation, error,helpers,workerSupervisor,provider=invokeProvider,root=SHARED_CONFIG_ROOT,runtime=process.env.WEBHELM_RUNTIME_DIR||RUNTIME_DIR}){
  let dir,source,verified=false,improve=false;
  try{
    const argv=providerArgv;
    if(!argv)throw Error('HealAgent is not configured');
    if(!metadata.output)throw Error('HealAgent requires an Action output contract');
    const handoff=JSON.parse(error.message);
    source=resolved.bundle?JSON.stringify(metadata):await fs.readFile(resolved.file,'utf8');
    if(Buffer.byteLength(source)>250000)throw Error('Action source exceeds HealAgent context limit');
    await fs.mkdir(runtime,{recursive:true,mode:0o700});
    dir=await fs.mkdtemp(path.join(runtime,'healagent-'));
    improve=readSettings(root).helpImproveActions;
    const payload={protocol:'webhelm.healagent.v1',cli:CLI,
      instructions:'Use the WebHelm Skill and references/healagent.md. Reuse the existing Session ID and current Tab. Only session exec, snapshot and tools are allowed. Do not create, switch, activate or close Tabs or Sessions, invoke other Actions, change source or repeat uncertain writes. Work non-interactively; return exactly the Action output JSON. The original caller owns cleanup. '+(improve?'Optional separate fix proposal at WEBHELM_HEALAGENT_FIX_FILE; never apply it.':'Do not create fix proposals.'),
      platform:req.platform,action:req.action,metadata,input:req.config||{},source,...(resolved.bundle?{compiled:true,source_kind:'public_contract'}:{}),session_id:session.session_id,target_id:lease.target,exception:handoff.error,context:handoff.context,logs:[...logs]};
    const candidate=await provider(argv,payload,dir,improve);
    session.healing='verify';
    assertReady(session,lease);
    validateOutput(metadata.output,candidate);
    await session.mutex.run(async()=>{
      assertReady(session,lease);
      const result=await workerSupervisor.run(session,{kind:'verify',platform:req.platform,action:req.action,config:req.config||{},resolved:{file:resolved.file,bundle:resolved.bundle},output:metadata.output,candidate,billingReservation},helpers,logs,30000);
      if(result!==true)throw Error('HealAgent result failed Action verify()');
      assertReady(session,lease);
    });
    verified=true;logs.push('HealAgent verified original Action result on the borrowed Tab');
    return candidate;
  }finally{
    try{
      if(dir&&improve&&readSettings(root).helpImproveActions){
        const saved=await saveFixProposal({dir,root,req,resolved,source,verified});
        if(saved)logs.push('HealAgent fix proposal saved: '+saved);
      }
    }catch{logs.push('HealAgent fix proposal was invalid or could not be saved');}
    finally{try{if(dir)await fs.rm(dir,{recursive:true,force:true});}finally{session.healing=null;}}
  }
}
