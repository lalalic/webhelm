import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createWebMCPNamespace} from '../../runtime/protocol/webmcp-namespace.mjs';
test('WebMCP namespace discovers tools and dispatches arbitrary names without exposing JS protocol properties',async()=>{
  const calls=[];
  const webmcp=createWebMCPNamespace({
    list:async options=>{calls.push(['list',options]);return [{name:'get-state'}];},
    read:async(name,input,options)=>{calls.push(['read',name,input,options]);return {ok:true};}
  });
  assert.deepEqual(await webmcp.tools({discovery_ms:10}),[{name:'get-state'}]);
  assert.deepEqual(await webmcp['get-state']({id:1}),{ok:true});
  assert.deepEqual(await webmcp.get_state({}, {timeout_ms:10}),{ok:true});
  assert.equal(webmcp.then,undefined);
  assert.equal(webmcp.constructor,undefined);
  assert.equal(webmcp.__proto__,undefined);
  assert.equal(webmcp.__list,undefined);
  assert.deepEqual(calls,[['list',{discovery_ms:10}],['read','get-state',{id:1},{}],['read','get_state',{}, {timeout_ms:10}]]);
  assert.equal(await Promise.resolve(webmcp),webmcp);
});
