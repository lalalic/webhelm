// A Session is stopped by its daemon owner, never by direct tab mutation.
export async function stopMatchingSessions(entries, predicate, stopSession) {
  const stopped = [], errors = [];
  for (const [sessionId, session] of [...entries]) {
    if (!predicate(session)) continue;
    try { stopped.push(await stopSession(sessionId)); }
    catch (error) {
      errors.push({session_id:sessionId,error:String(error?.message || error)});
    }
  }
  return {ok:errors.length === 0,stopped_count:stopped.length,
    error_count:errors.length,stopped,errors};
}

// Stop a named worker only after its own leases and durable queue are idle.
// Never close the user's Chrome or implicitly interrupt a mission.
export async function stopNamedProfile({name,busy,pause,release,queue,restartState,shutdown}){
 if(name==='default')throw Error('Default Profile is managed by the normal login guard');
 if(busy())throw Error('Finish active Sessions and Queue work before stopping this Profile');
 pause();
 try{
  await queue?.stopScheduler();
  const plan=await restartState();
  if(!plan.restart_allowed||busy())throw Error('Profile is busy');
  setTimeout(shutdown,150).unref();
  return {ok:true,stopping:true,pid:process.pid};
 }catch(error){release();throw error;}
}
