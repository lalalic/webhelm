import {randomUUID} from 'node:crypto';
import {statSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {spawn} from 'node:child_process';

export function parseResumeCommand(value){
  if(value==null)return null;
  if(!Array.isArray(value)||!value.length||value.length>64||
    value.some(s=>typeof s!=='string'||s.includes('\0')||Buffer.byteLength(s)>8192)||
    !isAbsolute(value[0])||!statSync(value[0],{throwIfNoEntry:false})?.isFile())
    throw Error('Resume command requires an absolute executable path and bounded arguments');
  return [...value];
}
export function userActionView(s){
  const a=s.userAction;
  return a?{request_id:a.id,message:a.message,requested_at:a.requestedAt,has_resume_command:!!a.command}:null;
}
function runCommand(args){
  return new Promise((resolve,reject)=>{
    const child=spawn(args[0],args.slice(1),{stdio:'ignore',shell:false});
    const timer=setTimeout(()=>{child.kill('SIGKILL');reject(Error('Resume command timed out; delivery uncertain, verify before retry'));},15000);
    child.once('error',e=>{clearTimeout(timer);reject(Error('Resume command failed to start: '+e.message));});
    child.once('close',(code,signal)=>{clearTimeout(timer);if(code===0)resolve();else reject(Error('Resume command exited '+(signal||code)+'; verify before retry'));});
  });
}
export function createUserActions({sessions,heartbeatSession,execute=runCommand}){
  function get(id){
    const s=sessions.get(id);
    if(!s||s.closing||s.poisoned||s.healing)throw Error('Unknown or expired Session');
    if(s.resumeRunning)throw Error('Resume already running');
    return s;
  }
  function askUser(req){
    const s=get(req.session_id),message=typeof req.message==='string'?req.message.trim():'';
    if(!message||Buffer.byteLength(message)>2048)throw Error('Message must contain 1–2048 bytes');
    const command=parseResumeCommand(req.resume_command);
    if(s.userAction)throw Error('Session already has a pending user action');
    heartbeatSession(s.session_id);
    const id=randomUUID();
    s.userAction={id,message,requestedAt:Date.now(),command};
    return {ok:true,session_id:s.session_id,status:'waiting_user',request_id:id};
  }
  async function resumeUser(req){
    const s=get(req.session_id),a=s.userAction;
    if(!a||a.id!==req.request_id)throw Error('User action no longer pending');
    heartbeatSession(s.session_id);
    s.resumeRunning=true;s.inFlight++;s.pendingEffects++;
    try{
      if(a.command)await execute(a.command);
      if(sessions.get(s.session_id)!==s||s.closing)throw Error('Session closed during resume');
      s.userAction=null;
      return {ok:true,session_id:s.session_id,request_id:a.id,state:'resumed'};
    }finally{s.resumeRunning=false;s.inFlight--;s.pendingEffects--;s.last_used_at=Date.now();}
  }
  return {askUser,resumeUser};
}
