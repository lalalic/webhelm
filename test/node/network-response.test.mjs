import test from 'node:test';
import assert from 'node:assert/strict';
import {observeJsonResponse,responseOptions} from '../../runtime/network-response.mjs';
const url='https://example.test/backend/conversation/id';
const options={url,navigate:'https://example.test/c/id',timeout_ms:80};
function browserFixture({body='{"ready":true}',base64Encoded=false}={}){
  const events=new Map(),calls=[];
  let navigation;
  const browser={closed:false,on(method,fn){
    const fns=events.get(method)||new Set();events.set(method,fns);fns.add(fn);
    return ()=>fns.delete(fn);
  },send(method,params,sessionId){
    calls.push({method,params,sessionId});
    if(method==='Page.navigate')return new Promise(resolve=>{navigation=resolve;});
    if(method==='Network.getResponseBody')return Promise.resolve({body,base64Encoded});
    throw Error('unexpected CDP method');
  }};
  const emit=(method,params,owner='owned')=>{for(const fn of events.get(method)||[])fn(params,owner);};
  const load=({id='req',owner='owned',loaderId='new',frameId='main',requestUrl=url+'?n=10',method='GET',status=200,mimeType='application/json',bytes=20}={})=>{
    emit('Network.requestWillBeSent',{requestId:id,loaderId,frameId,request:{url:requestUrl,method}},owner);
    emit('Network.responseReceived',{requestId:id,response:{url:requestUrl,status,mimeType}},owner);
    emit('Network.loadingFinished',{requestId:id,encodedDataLength:bytes},owner);
  };
  return {browser,calls,emit,load,ack:()=>navigation({loaderId:'new',frameId:'main'}),remaining:()=>[...events.values()].reduce((n,x)=>n+x.size,0)};
}
test('arms before navigation, correlates fresh main-frame loader, returns bounded JSON only',async()=>{
  const f=browserFixture();
  const pending=observeJsonResponse(f.browser,'owned',options,()=>true);
  assert.equal(f.remaining(),4);
  f.load({id:'other-tab',owner:'other'});
  f.load({id:'old-loader',loaderId:'old'});
  f.load({id:'subframe',frameId:'sub'});
  f.load({id:'wrong-path',requestUrl:url+'-other'});
  f.emit('Network.responseReceived',{requestId:'stale',response:{url,status:200,mimeType:'application/json'}});
  f.emit('Network.loadingFinished',{requestId:'stale'});
  f.load({id:'valid'});
  f.ack();
  assert.deepEqual(await pending,{status:200,url:url+'?n=10',json:{ready:true}});
  assert.deepEqual(f.calls.map(x=>[x.method,x.sessionId]),[['Page.navigate','owned'],['Network.getResponseBody','owned']]);
  assert.equal(f.calls[1].params.requestId,'valid');
  assert.equal(f.remaining(),0);
});
test('rejects non-JSON, non-GET, errors, and unknown requests; cleans listeners on timeout',async()=>{
  const f=browserFixture();
  const pending=observeJsonResponse(f.browser,'owned',options,()=>true);
  f.ack();
  f.load({id:'http-error',status:401});f.load({id:'html',mimeType:'text/html'});f.load({id:'post',method:'POST'});
  assert.equal(await pending,null);assert.equal(f.remaining(),0);assert.equal(f.calls.length,1);
});
test('decoded byte limit and ownership revocation fail closed',async()=>{
  const f=browserFixture({body:Buffer.from('{"long":"'.padEnd(100,'x')+'"}').toString('base64'),base64Encoded:true});
  const p=observeJsonResponse(f.browser,'owned',{...options,max_bytes:32},()=>true);f.ack();f.load();assert.equal(await p,null);
  const g=browserFixture();let owned=true;
  const q=observeJsonResponse(g.browser,'owned',options,()=>owned);g.ack();owned=false;g.load();assert.equal(await q,null);assert.equal(g.calls.length,1);
});
test('validates exact origin, protocol and bounded options',()=>{
  assert.throws(()=>responseOptions({...options,navigate:'https://other.test/'}),/share an origin/);
  assert.throws(()=>responseOptions({...options,url:'http://example.test/'}),/HTTPS/);
  assert.throws(()=>responseOptions({...options,timeout_ms:30001}),/limit/);
  assert.throws(()=>responseOptions({...options,max_bytes:9*1024*1024}),/limit/);
});
