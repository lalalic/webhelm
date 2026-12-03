import test from 'node:test';
import assert from 'node:assert/strict';
import {readWebMCPTool,webmcpReadOptions,listWebMCPTools,webmcpListOptions,createWebMCPNamespace} from '../../runtime/webmcp.mjs';

const opts={name:'get_state',input:{},discovery_ms:20,timeout_ms:20};
const tool=(frameId='main',readOnly=true)=>({name:'get_state',frameId,annotations:{readOnly}});
function fixture({registrations=[tool()],result={invocationId:'ours',status:'Completed',output:{conversationId:'id'}},beforeResult,afterEnable,enableError=false}={}){
  const events=new Map(),calls=[];
  const emit=(method,p,owner='owned')=>{for(const fn of events.get(method)||[])fn(p,owner);};
  const browser={closed:false,on(method,fn){
    if(!events.has(method))events.set(method,new Set());
    events.get(method).add(fn);return ()=>events.get(method).delete(fn);
  },async send(method,params,owner){
    calls.push({method,params,owner});
    switch(method){
      case 'Page.getFrameTree':return {frameTree:{frame:{id:'main'}}};
      case 'WebMCP.enable':
        if(enableError)throw Error(typeof enableError==='string'?enableError:'unknown domain');
        emit('WebMCP.toolsAdded',{tools:[tool()]},'foreign');
        emit('WebMCP.toolsAdded',{tools:registrations});
        afterEnable?.(emit);
        return {};
      case 'WebMCP.invokeTool':
        emit('WebMCP.toolResponded',{invocationId:'ours',status:'Completed',output:'foreign'},'foreign');
        emit('WebMCP.toolResponded',{invocationId:'unrelated',status:'Completed',output:'wrong'});
        beforeResult?.(emit);
        if(result)emit('WebMCP.toolResponded',result);
        return {invocationId:'ours'};
      case 'WebMCP.cancelInvocation':case 'WebMCP.disable':return {};
      default:throw Error('unexpected method');
    }
  }};
  return {browser,calls,remaining:()=>[...events.values()].reduce((n,s)=>n+s.size,0)};
}
test('WebMCP read correlates current main frame, owned CDP session and invocation, including early result',async()=>{
  const f=fixture();
  assert.deepEqual(await readWebMCPTool(f.browser,'owned',opts,()=>true),{conversationId:'id'});
  assert.deepEqual(f.calls.map(x=>x.method),['Page.getFrameTree','WebMCP.enable','WebMCP.invokeTool','WebMCP.disable']);
  assert.deepEqual(f.calls[2].params,{frameId:'main',toolName:'get_state',input:{}});
  assert.ok(f.calls.every(x=>x.owner==='owned'));assert.equal(f.remaining(),0);
});
test('missing, subframe and unsupported tools never invoke',async()=>{
  for(const settings of [{registrations:[]},{registrations:[tool('subframe')]},{enableError:true}]){
    const f=fixture(settings);
    assert.equal(await readWebMCPTool(f.browser,'owned',opts,()=>true),null);
    assert.ok(!f.calls.some(x=>x.method==='WebMCP.invokeTool'));assert.equal(f.remaining(),0);
  }
});
test('timeout cancels invocation and removes listeners; navigation invalidates response',async()=>{
  const f=fixture({result:null});
  assert.equal(await readWebMCPTool(f.browser,'owned',opts,()=>true),null);
  assert.deepEqual(f.calls.slice(-2).map(x=>x.method),['WebMCP.cancelInvocation','WebMCP.disable']);
  assert.equal(f.remaining(),0);
  const g=fixture({beforeResult:emit=>emit('Page.frameNavigated',{frame:{id:'main'}})});
  assert.equal(await readWebMCPTool(g.browser,'owned',opts,()=>true),null);
  assert.equal(g.remaining(),0);
});
test('read operations on same attachment serialize; revoked ownership fails closed',async()=>{
  const f=fixture();
  const a=readWebMCPTool(f.browser,'owned',opts,()=>true);
  const b=readWebMCPTool(f.browser,'owned',opts,()=>true);
  await Promise.all([a,b]);
  assert.deepEqual(f.calls.map(x=>x.method),[...Array(2)].flatMap(()=>['Page.getFrameTree','WebMCP.enable','WebMCP.invokeTool','WebMCP.disable']));
  const g=fixture();
  assert.equal(await readWebMCPTool(g.browser,'owned',opts,()=>false),null);
  assert.equal(g.calls.length,0);
});
test('invalid options and oversized/error output fail closed',async()=>{
  assert.throws(()=>webmcpReadOptions('',{}),/invalid/);
  assert.throws(()=>webmcpReadOptions('get_state',[],{}),/invalid/);
  for(const result of [{invocationId:'ours',status:'Error'},{invocationId:'ours',status:'Completed',output:'x'.repeat(1024*1024)}]){
    const f=fixture({result});assert.equal(await readWebMCPTool(f.browser,'owned',opts,()=>true),null);
  }
});

test('discovery returns current main-frame schemas including write tools without invoking them',async()=>{
  const state={...tool(),description:'Read state',inputSchema:{type:'object'},stackTrace:{private:true}};
  const send={...tool('main',false),name:'send',description:'Send',inputSchema:{type:'object',properties:{message:{type:'string'}}}};
  const f=fixture({registrations:[state,send,tool('subframe'),{...tool(),name:'removed'}],afterEnable:emit=>{
    setTimeout(()=>emit('WebMCP.toolsRemoved',{tools:[{name:'removed',frameId:'main'}]}),5);
    setTimeout(()=>emit('WebMCP.toolsAdded',{tools:[{...tool(),name:'late'}]}),10);
  }});
  const found=await listWebMCPTools(f.browser,'owned',{discovery_ms:30},()=>true);
  assert.deepEqual(found.map(x=>x.name),['get_state','send','late']);
  assert.deepEqual(found[0],{name:'get_state',description:'Read state',inputSchema:{type:'object'},annotations:{readOnly:true}});
  assert.deepEqual(found[1].inputSchema,send.inputSchema);
  assert.deepEqual(f.calls.map(x=>x.method),['Page.getFrameTree','WebMCP.enable','WebMCP.disable']);
  assert.equal(f.remaining(),0);
});
test('discovery returns empty tools on unsupported Chrome, distinguishes invalidated pages and transport failure',async()=>{
  const empty=fixture({registrations:[]});
  assert.deepEqual(await listWebMCPTools(empty.browser,'owned',{discovery_ms:0},()=>true),[]);
  const unsupported=fixture({enableError:true});
  assert.deepEqual(await listWebMCPTools(unsupported.browser,'owned',{discovery_ms:0},()=>true),[]);
  const oldChrome=fixture({enableError:"'WebMCP.enable' wasn't found"});
  assert.deepEqual(await listWebMCPTools(oldChrome.browser,'owned',{discovery_ms:0},()=>true),[]);
  const failed=fixture({enableError:'CDP WebSocket disconnected'});
  assert.equal(await listWebMCPTools(failed.browser,'owned',{discovery_ms:0},()=>true),null);
  const navigated=fixture({afterEnable:emit=>emit('Page.frameNavigated',{frame:{id:'main'}})});
  assert.equal(await listWebMCPTools(navigated.browser,'owned',{discovery_ms:0},()=>true),null);
  assert.throws(()=>webmcpListOptions({discovery_ms:5001}),/invalid/);
});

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

test('explicit invocation accepts registered write and unannotated tools',async()=>{
  for(const registration of [tool('main',false),{name:'get_state',frameId:'main'}]){
    const f=fixture({registrations:[registration]});
    assert.deepEqual(await readWebMCPTool(f.browser,'owned',opts,()=>true),{conversationId:'id'});
    assert.equal(f.calls.filter(x=>x.method==='WebMCP.invokeTool').length,1);
  }
});
