// Workflows end to end in the isolated Chrome and daemon: a managed Session
// tab is refused, and a user-owned Advance tab lists the run, finishes a
// hand-off and approves a write step with trusted clicks and confirmations.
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

export async function runWorkflowsScenario({attach, cdp, env, evaluate, first, mouseClick, testedRuntime, waitFor, worker, ws}) {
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
  const openFlows=async sid=>{
    await waitFor(()=>evaluate(sid,"!!document.getElementById('flows-tab')"),'Workflows tab');
    await evaluate(sid,"document.getElementById('flows-tab').click()");
  };

  // The user's own Advance tab lists the run from the daemon mailbox.
  const target=await cdp('Target.createTarget',{url:advance});
  const sid=await attach(target.targetId);
  await cdp('Page.enable',{},sid);
  await goOffline(sid);
  const dialogs=[];
  const onDialog=event=>{
    const msg=JSON.parse(event.data);
    if(msg.method!=='Page.javascriptDialogOpening'||msg.sessionId!==sid)return;
    dialogs.push(msg.params.message);
    cdp('Page.handleJavaScriptDialog',{accept:true},sid).catch(()=>{});
  };
  ws.addEventListener('message',onDialog);
  try {
    await waitFor(()=>evaluate(sid,"!!document.getElementById('reload') && !document.getElementById('reload').disabled"),'Advance start-up reads finished',300);
    await openFlows(sid);
    const card=`[data-run="${runId}"]`;
    await waitFor(()=>evaluate(sid,`!!document.querySelector('${card}')`),'run card',300);
    const text=await evaluate(sid,`document.querySelector('${card}').innerText`);
    assert.match(text,/E2E cross-site flow/);
    assert.match(text,/0 of 2 steps done/);
    assert.match(text,/Waiting on you/);
    console.log('WORKFLOWS PASS: the user-owned Advance tab lists the run');

    // A script click is not the user: nothing changes.
    await evaluate(sid,`document.querySelector('${card} .flow-waiting [data-step="sign"] button').click()`);
    assert.equal(dialogs.length,0);
    assert.equal(cli('status',runId).nodes[0].steps[0].state,'needs_user');

    await mouseClick(sid,`${card} .flow-waiting [data-step="sign"] button`);
    await waitFor(()=>cli('status',runId).nodes[0].steps[0].state==='done','hand-off finished by the user',120);
    assert.match(dialogs.at(-1),/Sign the form/);
    console.log('WORKFLOWS PASS: a trusted click and confirmation finish the hand-off');

    await waitFor(()=>evaluate(sid,`!!document.querySelector('${card} .flow-waiting [data-step="reply"] button')`),'approval button',120);
    await mouseClick(sid,`${card} .flow-waiting [data-step="reply"] button`);
    await waitFor(()=>cli('status',runId).nodes[0].steps[1].state==='ready','write step approved by the user',120);
    const run=JSON.parse(fs.readFileSync(path.join(env.WEBHELM_LOCAL_ROOT,'workflow-runs',runId+'.json'),'utf8'));
    assert.equal(run.steps.reply.approved_by,'user');
    assert.match(dialogs.at(-1),/Send the reply/);
    await waitFor(async()=>/1 of 2 steps done/.test(await evaluate(sid,`document.querySelector('${card}')?.innerText||''`)),'panel refreshed');
    console.log('WORKFLOWS PASS: a trusted click and confirmation approve the write step');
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
