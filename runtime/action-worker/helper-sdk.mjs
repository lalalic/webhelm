import {createWebMCPNamespace} from '../protocol/webmcp-namespace.mjs';

// Preserve the synchronous events() and target getters as well as the
// asynchronous helpers. No raw CDP or Session object crosses this boundary.
export function createHelperSdk({names,call,sync}) {
  const helpers={};
  for(const name of names) {
    helpers[name]=name==='events'
      ? (...args)=>sync(name,args)
      : (...args)=>call(name,args);
  }
  // Flat RPC capabilities become an ergonomic Session-scoped namespace.
  if(['design_mode.enter','design_mode.exit','design_mode.status'].some(name=>names.includes(name))){
    helpers.design_mode=Object.freeze({
      enter:()=>call('design_mode.enter',[]),
      exit:()=>call('design_mode.exit',[]),
      status:()=>call('design_mode.status',[]),
    });
  }
  // Always present; the daemon serves workflow.* only to ordinary Session
  // Exec, so inside Actions and HealAgent recovery each call is refused.
  helpers.workflow=Object.freeze(Object.fromEntries(['list','status','next','here','begin','done','block','fail','skip']
    .map(name=>[name,(...args)=>call('workflow.'+name,args)])));
  helpers.webmcp=createWebMCPNamespace({
    list:options=>call('webmcp.tools',[options]),
    read:(name,input,options)=>call('webmcp.tool',[name,input,options]),
  });
  for(const name of ['target_id','targetId'])
    Object.defineProperty(helpers,name,{get:()=>sync(name,[])});
  return helpers;
}
