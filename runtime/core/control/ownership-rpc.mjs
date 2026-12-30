import {PROFILE_NAME} from '../../config-paths.mjs';
import {vaultTransportKey} from '../../vault/vault-transport.mjs';
// Compute ownership inside the RPC fence; a delayed poll must not
// republish a Session whose Tab has already returned to the pool.
export function createOwnershipRpc({mutex,call,visibleSessions,ownedLeaseTabIds,queue}){
 return (session,method,args={})=>mutex.run(async()=>{
  if(method==='workspace.control.heartbeat'||method==='workspace.control.poll')
   args={...args,sessions:visibleSessions(),profile:PROFILE_NAME,vaultKey:vaultTransportKey()};
  if(method==='workspace.acquireIdentity'){
   await call(null,'workspace.control.heartbeat',{sessions:visibleSessions(),queue:queue(),profile:PROFILE_NAME});
   args={...args,excludedTabIds:ownedLeaseTabIds()};
  }
  return call(session,method,args);
 });
}
