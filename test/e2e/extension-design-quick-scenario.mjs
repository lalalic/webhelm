// Toolbar Design Mode quick start, end to end in the isolated Chrome and
// daemon: a user page is reopened in a new managed Session on the left, a new
// chat opens on the right in Split View, the user's own Tab is untouched, and
// leaving Design Mode stops the Session but keeps the chat. The composer fill
// is checked on local pages shaped like the ChatGPT, Claude and Gemini boxes.
import http from 'node:http';
import assert from 'node:assert/strict';
import {fillComposer} from '../../runtime/extension/design-quick.mjs';

const PAGES={
  '/page.html':'<title>Design target</title><h1>Design target</h1>',
  '/chatgpt.html':'<div id="prompt-textarea" class="ProseMirror" contenteditable="true"><p>draft</p></div>',
  '/claude.html':'<div class="ProseMirror" contenteditable="true" role="textbox"></div>',
  '/gemini.html':'<rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>',
  '/textarea.html':'<textarea hidden></textarea><textarea id="box"></textarea>',
};

export async function runDesignQuickScenario({attach, cdp, evaluate, first, request, rpc, waitFor, worker}) {
  const server=http.createServer((req,res)=>{
    const body=PAGES[new URL(req.url,'http://x').pathname];
    res.writeHead(body?200:404,{'content-type':'text/html'});res.end(body||'');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin='http://127.0.0.1:'+server.address().port;
  try{
    // 1. The injected fill works on each composer shape and keeps a draft.
    for(const [page,expect] of [['/chatgpt.html','draft'],['/claude.html',''],['/gemini.html',''],['/textarea.html','']]){
      const {targetId}=await cdp('Target.createTarget',{url:origin+page});
      const sid=await attach(targetId);
      await waitFor(()=>evaluate(sid,'document.readyState==="complete"'),'fixture '+page);
      const result=await evaluate(sid,`(${fillComposer.toString()})("WebHelm Design Mode prompt 0123456789abcdef")`);
      assert.equal(result.filled,true,page+' '+JSON.stringify(result));
      const text=await evaluate(sid,`(document.querySelector('#box')?.value ?? document.querySelector('[contenteditable=true]').innerText)`);
      assert.match(text,/Design Mode prompt 0123456789abcdef/);
      if(expect)assert.match(text,new RegExp('^'+expect),page+' keeps the draft first');
      await cdp('Target.closeTarget',{targetId});
    }
    console.log('DESIGN QUICK: composer fill works on ChatGPT, Claude, Gemini and textarea shapes');

    // 2. Quick start from an ordinary user page.
    await request({op:'stop',session_id:first.session_id}).catch(()=>{});
    const workerSid=await attach(worker.targetId);
    const user=await evaluate(workerSid,`chrome.tabs.create({url:${JSON.stringify(origin+'/page.html')},active:true})`);
    await waitFor(()=>evaluate(workerSid,`chrome.tabs.get(${user.id}).then(t=>t.status==='complete')`),'user page');
    await waitFor(async()=>(await rpc(workerSid,'workspace.control.status')).connected,'daemon connected');
    const pageUrl=origin+'/page.html';
    await assert.rejects(rpc(workerSid,'workspace.control.design.quick',{tabId:user.id,url:pageUrl+'?x'}),/Active tab changed/);
    await rpc(workerSid,'workspace.control.design.quick',{tabId:user.id,url:pageUrl,provider:'claude'});
    const state=await waitFor(async()=>{
      const s=await rpc(workerSid,'workspace.control.status');
      return !s.request&&s.lastResult?s:null;
    },'design start result',200);
    assert.equal(state.lastResult.ok,true,JSON.stringify(state.lastResult));
    const data=state.lastResult.data;
    console.log('DESIGN QUICK RESULT:',JSON.stringify(data));
    const left=await evaluate(workerSid,`chrome.tabs.get(${data.tab1_id})`);
    const right=await evaluate(workerSid,`chrome.tabs.get(${data.tab2_id})`);
    assert.equal(left.url,pageUrl,'the Session reopened the user page on the left');
    assert.match(right.pendingUrl||right.url,/^https:\/\/claude\.ai\//);
    assert.ok(left.splitViewId>=0&&left.splitViewId===right.splitViewId,'left and right share one Split View');
    assert.notEqual(data.tab2_id,user.id);
    const mine=await evaluate(workerSid,`chrome.tabs.get(${user.id})`);
    assert.equal(mine.url,pageUrl);assert.equal(mine.groupId,-1);
    assert.ok(!(mine.splitViewId>=0),'the user page itself is not moved into Split View');
    const sessions=(await request({op:'list'})).sessions||[];
    assert.ok(sessions.some(s=>s.session_id===data.session_id),'the quick Session is listed');

    // 3. Leaving Design Mode stops the quick Session and keeps the chat.
    await rpc(workerSid,'workspace.control.design.exit',{sessionId:data.session_id});
    await waitFor(async()=>!((await request({op:'list'})).sessions||[]).some(s=>s.session_id===data.session_id),'quick Session stopped',200);
    const kept=await evaluate(workerSid,`chrome.tabs.get(${data.tab2_id}).then(t=>({id:t.id,split:t.splitViewId,group:t.groupId}))`);
    assert.equal(kept.id,data.tab2_id);assert.equal(kept.group,-1);
    console.log('DESIGN QUICK PASS: page reopened on the left, chat on the right, own tab untouched, exit stopped the Session and kept the chat');
    await evaluate(workerSid,`chrome.tabs.remove([${user.id},${data.tab2_id}])`);
  }finally{server.close();}
}
