// Workflows end to end in the isolated Chrome and daemon: a user-owned Advance
// tab lists the installed workflows and starts a run; the side panel lists the
// runs, finishes a hand-off, approves a write step, opens a chat beside a
// Session to continue a run and deletes a run, each with trusted clicks and
// confirmations; a managed Session tab is refused.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {EXTENSION_ID} from '../../runtime/extension-manager.mjs';

const DEFINITION=`schema: webhelm.workflow/v1
slug: e2e-flow
title: E2E cross-site flow
nodes:
  - id: one
    title: First node
    steps:
      - id: sign
        kind: handoff
        reason: sign
        title: Sign the form
        site: https://example.com
        instructions: Sign the form yourself.
      - id: reply
        kind: agent
        title: Send the reply
        writes: true
        approval: user
        instructions: Draft and send the reply.
`;

export async function runWorkflowsScenario({attach, cdp, env, evaluate, first, request, rpc, testedRuntime, waitFor, worker, ws}) {
  // The commerce API is not part of this check: fail its calls at once so
  // Advance's start-up credit and statistics reads do not hold the mailbox.
  const offline=new Set();
  const failCommerce=event=>{
    const msg=JSON.parse(event.data);
    if(msg.method==='Fetch.requestPaused'&&offline.has(msg.sessionId))
      cdp('Fetch.failRequest',{requestId:msg.params.requestId,errorReason:'InternetDisconnected'},msg.sessionId).catch(()=>{});
  };
  ws.addEventListener('message',failCommerce);
  const goOffline=async sid=>{offline.add(sid);await cdp('Fetch.enable',{patterns:[{urlPattern:'*://api.qili2.com/*'},{urlPattern:'*://*.qili2.com/*'}]},sid)};
  await goOffline(await attach(worker.targetId));
  const cli=(...args)=>{
    const r=spawnSync(process.execPath,[path.join(testedRuntime,'bin/webhelm.mjs'),'workflow',...args],{env,encoding:'utf8'});
    assert.equal(r.status,0,r.stderr||r.stdout);
    return JSON.parse(r.stdout);
  };
  const file=path.join(env.WEBHELM_LOCAL_ROOT,'e2e-flow.yaml');
  fs.mkdirSync(env.WEBHELM_LOCAL_ROOT,{recursive:true});
  fs.writeFileSync(file,DEFINITION);
  cli('install',file);
  const runId=cli('start','e2e-flow').id;
  const advance=`chrome-extension://${EXTENSION_ID}/actions.html`;
  // Click only when the panel is idle, so a re-render cannot swallow the press.
  const idle=sid=>waitFor(()=>evaluate(sid,"!document.getElementById('flows-refresh').disabled && !/Loading/.test(document.getElementById('flows-status').textContent)"),'idle Workflows panel',300);
  // A trusted press and release at the element's place on screen. The page is
  // brought to the front and scrolled first, and the point is checked to be on
  // the element, so a late layout change cannot send the click elsewhere. Like
  // a person, press again if no confirmation came.
  const click=async(sid,selector)=>{
    const point=await waitFor(()=>evaluate(sid,`(()=>{const b=document.querySelector(${JSON.stringify(selector)});if(!b)return null;b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return r.width&&b.contains(document.elementFromPoint(x,y))?{x,y}:null})()`),'clickable '+selector,60);
    for(const type of ['mouseMoved','mousePressed','mouseReleased'])
      await cdp('Input.dispatchMouseEvent',{type,x:point.x,y:point.y,button:'left',clickCount:type==='mouseMoved'?0:1},sid);
  };
  const press=async(sid,selector,{dialog=true}={})=>{
    for(let attempt=0;attempt<3;attempt++){
      // Coming to the front fires focus handlers that can move the page, and a
      // stray press can land on another tab; settle and go back, as a person would.
      await cdp('Page.bringToFront',{},sid).catch(()=>{});
      await new Promise(r=>setTimeout(r,300));
      if(await evaluate(sid,"document.getElementById('flows-panel')?.hidden===true"))await openFlows(sid);
      await idle(sid);
      const before=dialogs.length;
      await click(sid,selector);
      if(!dialog||await waitFor(()=>dialogs.length>before,'confirmation',20).then(()=>true,()=>false))return;
    }
    throw Error('No confirmation after three presses on '+selector);
  };
  const openFlows=async sid=>{
    await waitFor(()=>evaluate(sid,"!!document.getElementById('flows-tab')"),'Workflows tab');
    await evaluate(sid,"document.getElementById('flows-tab').click()");
  };

  // The user's own Advance tab lists the installed workflows, not runs.
  const target=await cdp('Target.createTarget',{url:advance});
  const sid=await attach(target.targetId);
  await cdp('Page.enable',{},sid);
  await goOffline(sid);
  const dialogs=[],watched=new Set([sid]);
  const onDialog=event=>{
    const msg=JSON.parse(event.data);
    if(msg.method!=='Page.javascriptDialogOpening'||!watched.has(msg.sessionId))return;
    dialogs.push(msg.params.message);
    cdp('Page.handleJavaScriptDialog',{accept:true},msg.sessionId).catch(()=>{});
  };
  ws.addEventListener('message',onDialog);
  try {
    await waitFor(()=>evaluate(sid,"!!document.getElementById('reload') && !document.getElementById('reload').disabled"),'Advance start-up reads finished',300);
    await openFlows(sid);
    const def='[data-workflow="e2e-flow"]';
    // Listing is a read: if the first one lost a race with Advance start-up, ask again.
    let polls=0;
    await waitFor(async()=>{
      if(await evaluate(sid,`!!document.querySelector('${def}')`))return true;
      if(++polls%30===0)await evaluate(sid,"document.getElementById('flows-refresh').disabled||document.getElementById('flows-refresh').click()");
      return false;
    },'installed workflow card',300);
    const defText=await evaluate(sid,`document.querySelector('${def}').innerText`);
    assert.match(defText,/E2E cross-site flow/);
    assert.match(defText,/1 nodes · 2 steps · 1 runs/);
    assert.equal(await evaluate(sid,"document.querySelectorAll('[data-run]').length"),0,'Advance lists no runs');
    await evaluate(sid,`(e=>{e.value='Second run';e.dispatchEvent(new Event('input'))})(document.querySelector('${def} input[name="__title"]'))`);
    await evaluate(sid,`document.querySelector('${def} .flow-start button').click()`);
    assert.equal(cli('list').runs.length,1,'a script click starts nothing');
    await press(sid,`${def} .flow-start button`);
    const second=await waitFor(()=>cli('list').runs.find(r=>r.id!==runId),'run started from Advance',120);
    assert.equal(second.title,'Second run');
    assert.match(dialogs.at(-1),/Start a new run of "E2E cross-site flow"/);
    const started=JSON.parse(fs.readFileSync(path.join(env.WEBHELM_LOCAL_ROOT,'workflow-runs',second.id+'.json'),'utf8'));
    assert.equal(started.log[0].by,'user');
    await waitFor(async()=>/Started Second run\. Follow it in the side panel/.test(await evaluate(sid,"document.getElementById('flows-status').textContent")),'started status');
    console.log('WORKFLOWS PASS: Advance lists installed workflows only and starts a run with a trusted click');

    // The side panel opens from a trusted click in Advance and lists the runs.
    await press(sid,'#flows-side',{dialog:false});
    const panelTarget=await waitFor(async()=>(await cdp('Target.getTargets')).targetInfos.find(t=>t.url.endsWith('/sidepanel.html')),'side panel',60).catch(()=>null);
    if(!panelTarget)throw Error('This Chrome did not open a side panel target');
    const panel=await attach(panelTarget.targetId);
    await cdp('Page.enable',{},panel);
    await goOffline(panel);
    watched.add(panel);
    const card=`[data-run="${runId}"]`;
    const ids=await waitFor(async()=>{
      const found=await evaluate(panel,"[...document.querySelectorAll('details.flow-run[data-run]')].map(e=>e.dataset.run)");
      return found?.length===2&&found;
    },'side panel runs',200);
    assert.deepEqual(new Set(ids),new Set([runId,second.id]));
    assert.equal(await evaluate(panel,"!!document.getElementById('flows-library')"),false);
    await evaluate(panel,`document.querySelector('${card}').open=true`);
    const summary=await evaluate(panel,`(()=>{const c=document.querySelector('${card}');const n=c.querySelector('.flow-count');return {count:n.textContent,title:n.title,copy:c.querySelector('[data-copy]')?.dataset.copy,waiting:!!c.querySelector('.flow-waiting'),
      head:[...c.querySelector('summary .flow-tools').children].map(b=>b.dataset.chat||(b.classList.contains('flow-remove')?'remove':b.dataset.copy?'copy':'?'))}})()`);
    assert.equal(summary.count,'0/2');
    assert.match(summary.title,/0 of 2 steps done/);
    assert.equal(summary.copy,`/webhelm workflow run ${runId}`,'the run card copies the command an agent continues with');
    assert.equal(summary.waiting,false,'no separate Waiting on you block');
    assert.deepEqual(summary.head,['chatgpt','claude','gemini','copy','remove'],'chat, copy and delete sit together at the top');
    console.log('WORKFLOWS PASS: the side panel lists both runs');

    // Every status and button is an icon with words for hover and screen readers,
    // and nothing wraps at side-panel widths.
    for(const width of [280,320,400]){
      await cdp('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:2,mobile:false},panel);
      const layout=await evaluate(panel,`(()=>{
        const c=document.querySelector('${card}');
        const buttons=[...c.querySelectorAll('button')];
        const chips=[...c.querySelectorAll('.flow-chip')];
        const texts=[...c.querySelectorAll('h2,.flow-step-text>*,.flow-node summary>span,.flow-count')];
        const wrapped=texts.filter(e=>{const cs=getComputedStyle(e),lh=parseFloat(cs.lineHeight)||parseFloat(cs.fontSize)*1.3;return e.getBoundingClientRect().height>lh*1.5}).map(e=>e.textContent.slice(0,40));
        return {buttons:buttons.length,iconButtons:buttons.filter(b=>b.querySelector('svg')&&b.getAttribute('aria-label')&&b.title).length,
          chips:chips.length,iconChips:chips.filter(e=>e.querySelector('svg')&&e.getAttribute('aria-label')&&!e.textContent.trim()).length,
          wrapped,overflow:document.documentElement.scrollWidth>innerWidth,
          titleWidth:c.querySelector('summary h2').getBoundingClientRect().width,
          iconSizes:[...c.querySelectorAll('summary svg')].map(e=>Math.round(e.getBoundingClientRect().width)),
          overlap:(()=>{const h=c.querySelector('summary h2').getBoundingClientRect(),t=c.querySelector('summary .flow-tools').getBoundingClientRect();return h.right>t.left+1})()}})()`);
      assert.ok(layout.titleWidth>=60,'the run name keeps room at '+width+': '+layout.titleWidth);
      assert.ok(layout.iconSizes.every(w=>w>=14),'icons are drawn at '+width+': '+layout.iconSizes);
      assert.equal(layout.overlap,false,'the name and the tools do not overlap at '+width);
      assert.ok(layout.buttons>=6,JSON.stringify(layout));
      assert.equal(layout.iconButtons,layout.buttons,'every button is an icon with a label at '+width);
      assert.equal(layout.iconChips,layout.chips,'every status is an icon with a label at '+width);
      assert.deepEqual(layout.wrapped,[],'no text wraps at '+width);
      assert.equal(layout.overflow,false,'nothing overflows at '+width);
      const shot=await cdp('Page.captureScreenshot',{format:'png'},panel);
      fs.writeFileSync(path.join(process.env.WEBHELM_E2E_SHOTS||'/tmp',`side-panel-${width}.png`),Buffer.from(shot.data,'base64'));
    }
    await cdp('Emulation.clearDeviceMetricsOverride',{},panel);
    console.log('WORKFLOWS PASS: icons only, no wrapping at 280, 320 and 400 px');

    // A script click is not the user: nothing changes.
    await evaluate(panel,`document.querySelector('${card} .flow-node [data-step="sign"] button').click()`);
    assert.equal(dialogs.length,1);
    assert.equal(cli('status',runId).nodes[0].steps[0].state,'needs_user');
    await press(panel,`${card} .flow-node [data-step="sign"] button`);
    await waitFor(()=>cli('status',runId).nodes[0].steps[0].state==='done','hand-off finished by the user',300);
    assert.match(dialogs.at(-1),/Sign the form/);
    console.log('WORKFLOWS PASS: a trusted click and confirmation finish the hand-off');

    await waitFor(()=>evaluate(panel,`!!document.querySelector('${card} .flow-node [data-step="reply"] button')`),'approval button',120);
    await press(panel,`${card} .flow-node [data-step="reply"] button`);
    await waitFor(()=>cli('status',runId).nodes[0].steps[1].state==='ready','write step approved by the user',120);
    const run=JSON.parse(fs.readFileSync(path.join(env.WEBHELM_LOCAL_ROOT,'workflow-runs',runId+'.json'),'utf8'));
    assert.equal(run.steps.reply.approved_by,'user');
    assert.match(dialogs.at(-1),/Send the reply/);
    console.log('WORKFLOWS PASS: a trusted click and confirmation approve the write step');

    // A chat for this run: a new Session on the left and a ChatGPT chat on the
    // right, prompt filled in and never sent; the card then offers that chat.
    const sessionCount=async()=>((await request({op:'list'})).sessions||[]).length;
    const beforeChat=await sessionCount();
    await evaluate(panel,`document.querySelector('${card} summary [data-chat="chatgpt"]').click()`);
    await new Promise(r=>setTimeout(r,1500));
    assert.equal(await sessionCount(),beforeChat,'a script click opens no chat');
    await press(panel,`${card} summary [data-chat="chatgpt"]`,{dialog:false});
    const chatTab=await waitFor(async()=>{
      const saved=await evaluate(panel,"chrome.storage.session.get('webhelm.workflowChats.v1').then(r=>r['webhelm.workflowChats.v1']||{})");
      return saved?.[runId];
    },'chat paired with the run',300);
    assert.equal(chatTab.provider,'chatgpt');
    const right=await evaluate(panel,`chrome.tabs.get(${chatTab.tabId})`);
    assert.match(right.pendingUrl||right.url,/^https:\/\/chatgpt\.com\//);
    const sessions=(await request({op:'list'})).sessions||[];
    assert.ok(sessions.some(s=>s.session_id===chatTab.sessionId),'the chat has its own Session');
    await waitFor(async()=>/The chat is open/.test(await evaluate(panel,"document.getElementById('flows-status').textContent")),'chat status');
    await waitFor(()=>evaluate(panel,`!!document.querySelector('${card} summary [data-chat="open"]')`),'Open chat button');
    console.log('WORKFLOWS PASS: a trusted click opens a ChatGPT chat beside a new Session for the run');
    const workerSid=await attach(worker.targetId);
    await rpc(workerSid,'workspace.control.design.exit',{sessionId:chatTab.sessionId});
    await waitFor(async()=>!((await request({op:'list'})).sessions||[]).some(s=>s.session_id===chatTab.sessionId),'chat Session stopped',200);
    await evaluate(workerSid,`chrome.tabs.remove(${chatTab.tabId})`);

    // Deleting a run needs a trusted click and a confirmation.
    const other=`[data-run="${second.id}"]`;
    await evaluate(panel,`document.querySelector('${other}').open=true`);
    await evaluate(panel,`document.querySelector('${other} .flow-remove').click()`);
    assert.ok(cli('list').runs.some(r=>r.id===second.id),'a script click deletes nothing');
    await press(panel,`${other} .flow-remove`);
    await waitFor(()=>!cli('list').runs.some(r=>r.id===second.id),'run deleted by the user',120);
    assert.match(dialogs.at(-1),/Delete the run "Second run"/);
    await waitFor(()=>evaluate(panel,`!document.querySelector('${other}')`),'deleted run gone from the side panel');
    console.log('WORKFLOWS PASS: a trusted click and confirmation delete a run');
  } finally {
    ws.removeEventListener('message',onDialog);
    ws.removeEventListener('message',failCommerce);
  }
  // A tab that a managed Session owns gets no Workflow data and cannot
  // approve or finish steps, even when it opens the Advance page itself.
  const before=fs.readFileSync(path.join(env.WEBHELM_LOCAL_ROOT,'workflow-runs',runId+'.json'),'utf8');
  const sessionSid=await attach(first.target_id);
  await cdp('Page.navigate',{url:advance},sessionSid);
  await waitFor(()=>evaluate(sessionSid,"location.href.endsWith('/actions.html')&&document.readyState==='complete'"),'Advance in a Session tab');
  for(const [method,args] of [['workflows.status',{}],['workflows.request',{action:'workflows-list'}],['workflows.request',{action:'workflows-approve',runId,stepId:'reply'}]]){
    const answer=await evaluate(sessionSid,`chrome.runtime.sendMessage(${JSON.stringify({method,args})})`);
    assert.equal(answer.ok,false,method);
    assert.match(answer.error.message,/^Workflows require the WebHelm side panel or a user-owned Advance tab$/);
  }
  await cdp('Page.navigate',{url:`chrome-extension://${EXTENSION_ID}/sidepanel.html`},sessionSid);
  await waitFor(()=>evaluate(sessionSid,"location.href.endsWith('/sidepanel.html')&&document.readyState==='complete'"),'side panel page in a Session tab');
  const panelAnswer=await evaluate(sessionSid,"chrome.runtime.sendMessage({method:'workflows.status',args:{}})");
  assert.equal(panelAnswer.ok,false);
  assert.equal(fs.readFileSync(path.join(env.WEBHELM_LOCAL_ROOT,'workflow-runs',runId+'.json'),'utf8'),before,'a refused tab changes nothing');
  console.log('WORKFLOWS PASS: a managed Session tab is refused on Advance and on the side panel page');
}
