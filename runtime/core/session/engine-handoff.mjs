// Both engines serialize the same single-root Session record. Only the
// private Chrome identity envelope differs. Call under the switch journal.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {validateHandoffRecords} from './handoff.mjs';

export async function sessionsPermitRestart(request,count){
 if(count===0)return true;
 if(!Number.isSafeInteger(count)||count<0)return false;
 try{
  const state=await request({op:'restart-state'},false);
  return state.restart_allowed===true&&state.blocking_session_count===0&&state.blocking_lease_count===0;
 }catch{return false}
}
export function residentCount(prepared,engine){
 const count=prepared[engine==='rust'?'handoff_sessions':'resident_sessions'];
 if(!Number.isSafeInteger(count)||count<0||count>24)throw Error('Invalid prepared resident count');
 return count;
}
export function engineReceiptPath(runtime,engine){
 if(!['rust','node'].includes(engine))throw Error('Unknown handoff engine');
 return path.join(runtime,engine==='rust'?'session-handoff.json':'node-session-handoff.json');
}
export function readEngineHandoff({runtime,configRoot,engine,chrome,count}){
 const file=engineReceiptPath(runtime,engine),st=fs.lstatSync(file);
 if(!st.isFile()||st.size>65536||(process.platform!=='win32'&&(st.uid!==process.getuid()||(st.mode&0o077))))throw Error('Invalid private engine handoff receipt');
 const raw=fs.readFileSync(file,'utf8'),v=JSON.parse(raw);
 const pid=engine==='rust'?v.chrome_pid:v.chrome?.pid;
 if(v.schema!==1||!Number.isSafeInteger(chrome.pid)||chrome.pid<=1||pid!==chrome.pid||
    typeof chrome.endpoint!=='string'||(engine==='node'&&v.chrome?.endpoint!==chrome.endpoint))
  throw Error('Engine handoff Chrome identity mismatch');
 validateHandoffRecords(v.sessions,configRoot);
 if(v.sessions.length!==count)throw Error('Engine handoff resident count changed');
 return {file,raw,sessions:v.sessions};
}
export function transferEngineHandoff({runtime,configRoot,from,to,chrome,count,expectedRaw}){
 if(from===to)throw Error('Cannot transfer to the same engine');
 const old=readEngineHandoff({runtime,configRoot,engine:from,chrome,count});
 if(expectedRaw!==undefined&&old.raw!==expectedRaw)throw Error('Prepared engine handoff changed');
 const target=engineReceiptPath(runtime,to),temp=target+'.'+randomUUID()+'.tmp';
 const value=to==='node'?{schema:1,chrome:{pid:chrome.pid,endpoint:chrome.endpoint},sessions:old.sessions}
 :{schema:1,chrome_pid:chrome.pid,sessions:old.sessions};
 // Exclusive link: a crash leaves at least one receipt plus the switch
 // journal. Never overwrite an existing receipt or launch a second owner.
 try{
  fs.writeFileSync(temp,JSON.stringify(value)+'\n',{flag:'wx',mode:0o600});
  fs.linkSync(temp,target);
  fs.unlinkSync(old.file);
 }finally{fs.rmSync(temp,{force:true})}
 return old.sessions;
}
