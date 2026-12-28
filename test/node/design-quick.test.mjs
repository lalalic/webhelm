import test from 'node:test';
import assert from 'node:assert/strict';
import {aiSiteFor,quickChoice,designPrompt,cliPrefix,requestQuickDesign,attachQuickDesign} from '../../runtime/extension/design-quick.mjs';
import {ControlChannel} from '../../runtime/extension/control-channel.mjs';

test('toolbar offers the chat itself on AI sites and three chats on other pages',()=>{
  assert.equal(aiSiteFor('https://chatgpt.com/c/abc').id,'chatgpt');
  assert.equal(aiSiteFor('https://chat.openai.com/').id,'chatgpt');
  assert.equal(aiSiteFor('https://claude.ai/chat/1').id,'claude');
  assert.equal(aiSiteFor('https://gemini.google.com/app/x').id,'gemini');
  assert.equal(aiSiteFor('http://chatgpt.com/'),null);
  assert.equal(aiSiteFor('https://evil.chatgpt.com.example/'),null);
  assert.deepEqual(quickChoice('https://claude.ai/new').mode,'chat');
  const page=quickChoice('https://www.figma.com/community');
  assert.equal(page.mode,'page');
  assert.deepEqual(page.sites.map(s=>s.id),['chatgpt','claude','gemini']);
  assert.equal(quickChoice('http://127.0.0.1:5173/').mode,'page');
  assert.equal(quickChoice('chrome://settings').mode,'none');
  assert.equal(quickChoice('chrome-extension://abc/actions.html').mode,'none');
});

test('prompt names the exact Session and the Profile, never sends anything',()=>{
  assert.equal(cliPrefix('default'),'webhelm');
  assert.equal(cliPrefix('work'),'webhelm --profile work');
  assert.equal(cliPrefix('bad name; rm'),'webhelm');
  const blank=designPrompt({sessionId:'0123456789abcdef'});
  assert.match(blank,/Session 0123456789abcdef/);
  assert.match(blank,/`webhelm session exec 0123456789abcdef`/);
  assert.match(blank,/goto_url/);
  const page=designPrompt({sessionId:'0123456789abcdef',profile:'work',pageUrl:'https://example.com/a'});
  assert.match(page,/`webhelm --profile work session exec 0123456789abcdef`/);
  assert.match(page,/https:\/\/example\.com\/a/);
  assert.throws(()=>designPrompt({sessionId:'x'}),/Invalid/);
});

function storage(){const data={};return {get:async k=>({[k]:data[k]}),set:async v=>Object.assign(data,v)};}
function fakeControl(now=1000){
  const chrome={storage:{session:storage()}};
  const control=new ControlChannel(chrome,()=>now,()=>'req-1');
  return control;
}

test('mailbox accepts exactly one of a chat Tab or a page address',async()=>{
  const control=fakeControl();
  await control.heartbeat([],[], 'default');
  await assert.rejects(control.requestDesign({provider:'bing',companionTabId:3,url:null}),/Invalid Design Mode chat/);
  await assert.rejects(control.requestDesign({provider:'claude',companionTabId:3,url:'https://a.example/'}),/Invalid Design Mode request/);
  await assert.rejects(control.requestDesign({provider:'claude',companionTabId:null,url:'file:///etc/passwd'}),/Invalid Design Mode request/);
  await assert.rejects(control.requestDesign({provider:'claude',companionTabId:null,url:'javascript:alert(1)'}),/Invalid Design Mode request/);
  const queued=await control.requestDesign({provider:'gemini',companionTabId:null,url:'https://a.example/x'});
  assert.equal(queued.state,'pending');
  const polled=await control.poll([],[], 'default');
  assert.deepEqual(polled,{id:'req-1',action:'design-start',design:{provider:'gemini',companionTabId:null,url:'https://a.example/x'}});
  const done=await control.complete('req-1',{ok:true,data:{session_id:'s',tab2_id:9,prompt_filled:true}});
  assert.deepEqual(done.data,{session_id:'s',tab2_id:9,prompt_filled:true});
});

function world({activeUrl='https://www.figma.com/',leased=[]}={}){
  const tabs=new Map([[1,{id:1,windowId:7,url:activeUrl,active:true,groupId:-1,pinned:false,status:'complete'}],
    [50,{id:50,windowId:7,url:'about:blank',groupId:2,pinned:false,status:'complete'}]]);
  let next=100;const created=[],removed=[],scripts=[],bound=[];
  const chromeApi={
    tabs:{
      query:async()=>[tabs.get(1)],
      get:async id=>{if(!tabs.has(id))throw Error('No tab with id: '+id);return tabs.get(id);},
      create:async opts=>{const tab={id:next++,windowId:opts.windowId,url:opts.url,groupId:-1,pinned:false,status:'complete'};tabs.set(tab.id,tab);created.push(opts);return tab;},
      remove:async id=>{removed.push(id);tabs.delete(id);},
    },
    tabGroups:{get:async()=>({title:'WebHelm'})},
    scripting:{executeScript:async opts=>{scripts.push(opts);return [{result:{filled:true}}];}},
  };
  const manager={isOwnedTab:tab=>tab.groupId===2,designCompanionTabIds:new Set(),configuredWorkspace:async t=>({entry:t==='WebHelm'?{}:null})};
  const sessions=[{session_id:'0123456789abcdef',workspace:'WebHelm',tabId:50,tabIds:[50,...leased]}];
  const requests=[];
  const control={status:async()=>({connected:true,sessions}),requestDesign:async d=>{requests.push(d);return {id:'r',state:'pending'};}};
  const design={reconcile:async()=>{},bindings:()=>[],bindSession:async(sid,id)=>{bound.push([sid,id]);return {active:true};}};
  return {chromeApi,manager,control,design,tabs,created,removed,scripts,bound,requests};
}

test('popup request resolves the focused Tab itself and refuses changed or owned Tabs',async()=>{
  const w=world();
  await assert.rejects(requestQuickDesign(w,{tabId:1,url:'https://other.example/',provider:'claude'}),/Active tab changed/);
  await assert.rejects(requestQuickDesign(w,{tabId:1,url:'https://www.figma.com/'}),/Choose ChatGPT/);
  await requestQuickDesign(w,{tabId:1,url:'https://www.figma.com/',provider:'claude'});
  assert.deepEqual(w.requests.at(-1),{provider:'claude',companionTabId:null,url:'https://www.figma.com/'});
  const chat=world({activeUrl:'https://chatgpt.com/c/1'});
  await requestQuickDesign(chat,{tabId:1,url:'https://chatgpt.com/c/1',provider:'gemini'});
  assert.deepEqual(chat.requests.at(-1),{provider:'chatgpt',companionTabId:1,url:null});
  const owned=world({leased:[1]});
  await assert.rejects(requestQuickDesign(owned,{tabId:1,url:'https://www.figma.com/',provider:'claude'}),/already belongs to WebHelm/);
});

test('daemon attach opens a new chat outside the group, binds it and fills the prompt',async()=>{
  const w=world();
  const result=await attachQuickDesign(w,{sessionId:'0123456789abcdef',design:{provider:'claude',companionTabId:null,url:'https://www.figma.com/'},profile:'default'});
  assert.deepEqual(w.created,[{windowId:7,url:'https://claude.ai/new',active:false}]);
  assert.deepEqual(w.bound,[['0123456789abcdef',100]]);
  assert.equal(w.scripts[0].target.tabId,100);
  assert.match(w.scripts[0].args[0],/figma\.com/);
  assert.equal(result.prompt_filled,true);
  assert.equal(result.tab1_id,50);
  // An existing chat Tab is reused and must still be that chat.
  const chat=world({activeUrl:'https://gemini.google.com/app'});
  await attachQuickDesign(chat,{sessionId:'0123456789abcdef',design:{provider:'gemini',companionTabId:1,url:null}});
  assert.deepEqual(chat.created,[]);
  assert.deepEqual(chat.bound,[['0123456789abcdef',1]]);
  await assert.rejects(attachQuickDesign(chat,{sessionId:'0123456789abcdef',design:{provider:'claude',companionTabId:1,url:null}}),/chat tab closed or changed/);
  // A failed bind closes only the chat Tab it created.
  const failing=world();
  failing.design.bindSession=async()=>{throw Error('Second Tab is pinned or already in Split View');};
  await assert.rejects(attachQuickDesign(failing,{sessionId:'0123456789abcdef',design:{provider:'chatgpt',companionTabId:null,url:'https://x.example/'}}),/Split View/);
  assert.deepEqual(failing.removed,[100]);
});
