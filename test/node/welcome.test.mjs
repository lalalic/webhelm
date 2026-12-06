import test from 'node:test';
import assert from 'node:assert/strict';
import {showFirstWelcome,WELCOME_KEY} from '../../runtime/extension/welcome-on-install.mjs';
function fixture(active){
 const state={},calls=[];
 const api={storage:{local:{get:async()=>({...state}),set:async data=>Object.assign(state,data)}},
  runtime:{getURL:p=>'chrome-extension://fixture/'+p},
  tabs:{query:async()=>active?[active]:[],update:async(id,props)=>calls.push({id,...props}),create:async props=>calls.push(props)}};
 return {api,state,calls};
}
test('welcome appears once on fresh installation, reusing a normal blank tab',async()=>{
 const {api,state,calls}=fixture({id:2,groupId:-1,url:'about:blank'});
 assert.equal(await showFirstWelcome(api,{reason:'install'}),true);
 assert.equal(state[WELCOME_KEY],true);
 assert.deepEqual(calls,[{id:2,url:'chrome-extension://fixture/welcome.html'}]);
 assert.equal(await showFirstWelcome(api,{reason:'install'}),false);
 assert.equal(calls.length,1);
});
test('updates never show welcome; an existing user tab is not navigated or deactivated',async()=>{
 const {api,calls,state}=fixture({id:2,groupId:-1,url:'https://example.com'});
 for(const reason of ['update','chrome_update','shared_module_update'])assert.equal(await showFirstWelcome(api,{reason}),false);
 assert.deepEqual(state,{});assert.deepEqual(calls,[]);
 await showFirstWelcome(api,{reason:'install'});
 assert.deepEqual(calls,[{url:'chrome-extension://fixture/welcome.html',active:false}]);
});
test('managed or pinned blank tabs are not reused',async()=>{
 for(const tab of [{id:2,groupId:7,url:'about:blank'},{id:2,groupId:-1,pinned:true,url:'about:blank'}]){
  const {api,calls}=fixture(tab);await showFirstWelcome(api,{reason:'install'});
  assert.deepEqual(calls,[{url:'chrome-extension://fixture/welcome.html',active:false}]);
 }
});
