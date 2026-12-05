import test from 'node:test';
import assert from 'node:assert/strict';
import {createUserActions,userActionView,parseResumeCommand} from '../../runtime/core/session/user-action.mjs';
import {staleSession} from '../../runtime/session-lifecycle.mjs';
function fixture(execute){
 const s={session_id:'owned',last_used_at:0,inFlight:0,pendingEffects:0};
 const sessions=new Map([[s.session_id,s]]);
 return {s,sessions,...createUserActions({sessions,heartbeatSession:()=>{s.last_used_at=Date.now()},execute})};
}
test('request is nonblocking, private, and does not exempt idle expiry',async()=>{
 const {s,askUser,resumeUser}=fixture();
 const req=askUser({session_id:'owned',message:' Sign in '});
 assert.equal(req.status,'waiting_user');
 assert.equal(userActionView(s).message,'Sign in');
 assert.equal(Object.hasOwn(userActionView(s),'command'),false);
 assert.ok(staleSession(s,s.last_used_at+300000));
 assert.throws(()=>askUser({session_id:'owned',message:'again'}),/pending/);
 await assert.rejects(resumeUser({session_id:'owned',request_id:'stale'}),/no longer pending/);
 assert.equal((await resumeUser(req)).state,'resumed');
 assert.equal(userActionView(s),null);
});
test('callback command must be explicit argv and successful real callback clears the request',async()=>{
 assert.throws(()=>parseResumeCommand('echo hi'));
 assert.throws(()=>parseResumeCommand(['echo','hi']));
 assert.throws(()=>parseResumeCommand(['/missing-webhelm-resume-command']));
 const {s,askUser,resumeUser}=fixture();
 const req=askUser({session_id:'owned',message:'Continue',resume_command:[process.execPath,'-e','process.exit(0)']});
 assert.equal(userActionView(s).has_resume_command,true);
 await resumeUser(req);
 assert.equal(userActionView(s),null);
});
test('failed callback leaves pending request and rejects concurrent resume',async()=>{
 let reject;
 const {s,askUser,resumeUser}=fixture(()=>new Promise((_,r)=>{reject=r}));
 const req=askUser({session_id:'owned',message:'Continue',resume_command:[process.execPath]});
 const pending=resumeUser(req);
 assert.equal(s.pendingEffects,1);
 assert.equal(staleSession(s,s.last_used_at+300000),false);
 await assert.rejects(resumeUser(req),/already running/);
 reject(Error('callback failed'));
 await assert.rejects(pending,/callback failed/);
 assert.equal(userActionView(s).request_id,req.request_id);
 assert.equal(s.pendingEffects,0);
});
