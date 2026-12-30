// Profile Vault end to end in the isolated Chrome and daemon, with dummy
// values only: the user's own Advance tab adds, edits and deletes entries
// with trusted clicks; the value is sealed before it leaves the page; a
// Session lists names only, fills an entry on its own HTTPS site, cannot read
// it back, and is refused on another site; a managed Session tab is refused.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {EXTENSION_ID} from '../../runtime/extension-manager.mjs';

const DUMMY='e2e-dummy-'+Math.random().toString(36).slice(2,12);
const TEXT_DUMMY='e2e-text-'+Math.random().toString(36).slice(2,10);

export async function runVaultScenario({attach, cdp, env, evaluate, first, request, testedRuntime, waitFor, worker, ws}) {
  const offline=new Set();
  const failCommerce=event=>{
    const msg=JSON.parse(event.data);
    if(msg.method==='Fetch.requestPaused'&&offline.has(msg.sessionId))
      cdp('Fetch.failRequest',{requestId:msg.params.requestId,errorReason:'InternetDisconnected'},msg.sessionId).catch(()=>{});
  };
  ws.addEventListener('message',failCommerce);
  const goOffline=async sid=>{offline.add(sid);await cdp('Fetch.enable',{patterns:[{urlPattern:'*://api.qili2.com/*'},{urlPattern:'*://*.qili2.com/*'}]},sid)};
  const workerSid=await attach(worker.targetId);
  await goOffline(workerSid);
  const cli=(...args)=>{
    const r=spawnSync(process.execPath,[path.join(testedRuntime,'bin/webhelm.mjs'),'vault',...args],{env,encoding:'utf8'});
    return {status:r.status,out:r.stdout,err:r.stderr};
  };
  const listed=()=>JSON.parse(cli('list').out).entries;
  const vaultFile=path.join(env.WEBHELM_LOCAL_ROOT,'vault','vault.json');
  const advance=`chrome-extension://${EXTENSION_ID}/actions.html`;
  const target=await cdp('Target.createTarget',{url:advance});
  const sid=await attach(target.targetId);
  await cdp('Page.enable',{},sid);
  await goOffline(sid);
  const dialogs=[];
  const onDialog=event=>{
    const msg=JSON.parse(event.data);
    if(msg.method!=='Page.javascriptDialogOpening'||msg.sessionId!==sid)return;
    dialogs.push(msg.params.message);
    cdp('Page.handleJavaScriptDialog',{accept:true},msg.sessionId).catch(()=>{});
  };
  ws.addEventListener('message',onDialog);
  const idle=()=>waitFor(()=>evaluate(sid,"!document.getElementById('vault-refresh').disabled"),'idle Vault panel',300);
  const click=async selector=>{
    await cdp('Page.bringToFront',{},sid).catch(()=>{});
    if(await evaluate(sid,"document.getElementById('vault-panel').hidden"))await evaluate(sid,"document.getElementById('vault-tab').click()");
    await idle();
    const point=await waitFor(()=>evaluate(sid,`(()=>{const b=document.querySelector(${JSON.stringify(selector)});if(!b)return null;b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return r.width&&document.elementFromPoint(x,y)===b?{x,y}:null})()`),'clickable '+selector,60).catch(async error=>{throw Error(error.message+' '+JSON.stringify(await evaluate(sid,`(()=>{const b=document.querySelector(${JSON.stringify(selector)});if(!b)return 'missing';const r=b.getBoundingClientRect();const e=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {r:[r.x,r.y,r.width,r.height],hit:e&&(e.id||e.tagName),disabled:b.disabled,vh:innerHeight,status:document.getElementById('vault-status').textContent}})()`)))});
    for(const type of ['mouseMoved','mousePressed','mouseReleased'])
      await cdp('Input.dispatchMouseEvent',{type,x:point.x,y:point.y,button:'left',clickCount:type==='mouseMoved'?0:1},sid);
  };
  // Fill the form as a person would.
  const fillForm=async({name,sites=[],title='',value})=>{
    await evaluate(sid,`(()=>{const $=id=>document.getElementById(id);if(!$('vault-name').readOnly)$('vault-name').value=${JSON.stringify(name)};$('vault-sites').value=${JSON.stringify(sites.join('\n'))};$('vault-title').value=${JSON.stringify(title)};$('vault-value').value='';$('vault-value').focus();return true})()`);
    // Headless Chrome may not route key input to a background extension tab;
    // set the field as typing would. The Save press below is still trusted.
    if(value)await evaluate(sid,`(e=>{e.value=${JSON.stringify(value)};e.dispatchEvent(new InputEvent('input',{bubbles:true}));return true})(document.getElementById('vault-value'))`);
  };
  const statusText=()=>evaluate(sid,"document.getElementById('vault-status').textContent");
  try{
    await waitFor(()=>evaluate(sid,"!!document.getElementById('reload') && !document.getElementById('reload').disabled"),'Advance start-up reads finished',300);
    await evaluate(sid,"document.getElementById('vault-tab').click()");
    // Listing is a read: if the first one lost a race with Advance start-up, ask again.
    let polls=0;
    await waitFor(async()=>{
      if(!(await evaluate(sid,"document.getElementById('vault-empty').hidden")))return true;
      if(++polls%30===0)await evaluate(sid,"document.getElementById('vault-refresh').disabled||document.getElementById('vault-refresh').click()");
      return false;
    },'empty Vault listed',300).catch(async error=>{throw Error(error.message+': '+await statusText())});

    // A script submit is not the user: nothing is saved.
    await fillForm({name:'e2e-login',sites:['https://example.com'],title:'E2E login',value:DUMMY});
    await evaluate(sid,"document.getElementById('vault-save').click()");
    await new Promise(r=>setTimeout(r,1500));
    assert.equal(fs.existsSync(vaultFile),false,'a script click saves nothing');
    await fillForm({name:'e2e-login',sites:['https://example.com'],title:'E2E login',value:DUMMY});
    await click('#vault-save');
    await waitFor(async()=>/Saved/.test(await statusText()),'entry saved',300).catch(async error=>{throw Error(error.message+': '+await statusText()+' value='+(await evaluate(sid,"document.getElementById('vault-value').value.length"))+' panel hidden='+(await evaluate(sid,"document.getElementById('vault-panel').hidden")))});
    assert.equal(await evaluate(sid,"document.getElementById('vault-value').value"),'','the typed value is cleared');
    await fillForm({name:'e2e-text',title:'Shared email',value:TEXT_DUMMY});
    await click('#vault-save');
    await waitFor(async()=>(await evaluate(sid,"document.querySelectorAll('[data-vault]').length"))===2,'two entries listed',300);
    // WEBHELM_E2E_SHOTS=DIR keeps a picture of the Vault tab for a visual check.
    if(process.env.WEBHELM_E2E_SHOTS){
      await cdp('Emulation.setDeviceMetricsOverride',{width:1000,height:900,deviceScaleFactor:1,mobile:false},sid);
      await evaluate(sid,"document.getElementById('vault-title').value='';document.getElementById('vault-panel').scrollIntoView()");
      const shot=await cdp('Page.captureScreenshot',{format:'png'},sid);
      fs.mkdirSync(process.env.WEBHELM_E2E_SHOTS,{recursive:true});
      fs.writeFileSync(path.join(process.env.WEBHELM_E2E_SHOTS,'vault-tab.png'),Buffer.from(shot.data,'base64'));
      await cdp('Emulation.clearDeviceMetricsOverride',{},sid);
    }
    const page=await evaluate(sid,'document.body.innerText');
    assert.equal(page.includes(DUMMY)||page.includes(TEXT_DUMMY),false,'Advance never shows a value');
    const mailbox=JSON.stringify(await evaluate(workerSid,'chrome.storage.session.get(null)'));
    assert.equal(mailbox.includes(DUMMY)||mailbox.includes(TEXT_DUMMY),false,'the mailbox never holds a value');
    const disk=fs.readFileSync(vaultFile,'utf8');
    assert.equal(disk.includes(DUMMY)||disk.includes('e2e-login'),false,'the Vault file is encrypted');
    assert.equal(fs.statSync(vaultFile).mode&0o777,0o600);
    const names=listed();
    assert.deepEqual(names.map(e=>e.name),['e2e-login','e2e-text']);
    assert.deepEqual(names.map(e=>[e.title,e.anySite]),[['E2E login',false],['Shared email',true]],'agents see titles; an entry with no site is for any HTTPS site');
    assert.equal(cli('list').out.includes(DUMMY),false);
    const add=cli('add','e2e-other');
    assert.notEqual(add.status,0);
    assert.match(add.err,/Only you add, change or delete Vault entries/);
    console.log('VAULT PASS: Advance saves sealed values with trusted clicks; the CLI lists names only and cannot write');

    // A Session lists names and fills on the entry's own HTTPS site.
    const session=(await request({op:'start',url:'https://example.com/'})).session_id;
    const exec=code=>request({op:'exec',session_id:session,code}).catch(error=>({ok:false,error:error.message}));
    try{
      const seen=await exec('await vault_entries()');
      assert.equal(seen.ok,true,JSON.stringify(seen));
      assert.deepEqual(seen.value.map(e=>e.name),['e2e-login','e2e-text']);
      assert.equal(JSON.stringify(seen).includes(DUMMY),false);
      await exec("await wait_for_load()");
      const inject=`await js(\`(()=>{document.body.insertAdjacentHTML('beforeend','<input id="pw" type="password"><input id="t" type="text"><textarea id="other"></textarea>');for(const id of ['pw','t'])document.getElementById(id).addEventListener('input',e=>{document.title=id+':'+e.target.value.length});return true})()\`)`;
      assert.equal((await exec(inject)).ok,true);
      const wrongKind=await exec("await secure_fill({vault:'e2e-login',selector:'#other'})");
      assert.equal(wrongKind.ok,false);
      assert.match(JSON.stringify(wrongKind),/password, one-time-code or single-line text/);
      const filled=await exec("await secure_fill({vault:'e2e-login',selector:'#pw'})");
      assert.equal(filled.ok,true,JSON.stringify(filled));
      assert.deepEqual(filled.value,{filled:true,vault:'e2e-login'});
      assert.equal(JSON.stringify(filled).includes(DUMMY),false);
      assert.equal((await exec('await title()')).value,'pw:'+DUMMY.length,'the page received the value');
      const read=await exec("await js('document.getElementById(\"pw\").value')");
      assert.equal(read.ok,false,'js cannot read the value back');
      assert.match(JSON.stringify(read),/js, js_in_frame and custom Helper CDP are off/);
      assert.equal(JSON.stringify(read).includes(DUMMY),false);
      const snap=JSON.stringify(await exec('await snapshot()'));
      assert.equal(snap.includes(DUMMY),false,'snapshot redacts the field');
      const text=await exec("await secure_fill({vault:'e2e-text',selector:'#t'})");
      assert.equal(text.ok,true,JSON.stringify(text));
      assert.equal((await exec('await title()')).value,'t:'+TEXT_DUMMY.length);
      assert.equal(JSON.stringify(await exec('await snapshot()')).includes(TEXT_DUMMY),false);
      // Navigating ends the lock.
      assert.equal((await exec("await goto_url('https://example.com/')")).ok,true);
      assert.equal((await exec("await js('1+1')")).value,2);
      // Another site gets nothing.
      assert.equal((await exec("await goto_url('https://example.org/')")).ok,true);
      assert.equal((await exec(`await js(\`(()=>{document.body.insertAdjacentHTML('beforeend','<input id="pw" type="password">');return true})()\`)`)).ok,true);
      assert.equal((await exec(`await js(\`(()=>{document.body.insertAdjacentHTML('beforeend','<input id="mail" type="email">');document.getElementById('mail').addEventListener('input',e=>{document.title='mail:'+e.target.value.length});return true})()\`)`)).ok,true);
      const shared=await exec("await secure_fill({vault:'e2e-text',selector:'#mail'})");
      assert.equal(shared.ok,true,JSON.stringify(shared));
      assert.equal((await exec('await title()')).value,'mail:'+TEXT_DUMMY.length,'an entry with no site fills on another HTTPS site');
      assert.equal((await exec("await goto_url('https://example.org/')")).ok,true);
      assert.equal((await exec(`await js(\`(()=>{document.body.insertAdjacentHTML('beforeend','<input id="pw" type="password">');return true})()\`)`)).ok,true);
      const elsewhere=await exec("await secure_fill({vault:'e2e-login',selector:'#pw'})");
      assert.equal(elsewhere.ok,false);
      assert.match(JSON.stringify(elsewhere),/is for https:\/\/example.com and their subdomains, not this page/);
      assert.equal((await exec("await js('document.getElementById(\"pw\").value')")).value,'','nothing was typed on another site');
      console.log('VAULT PASS: a Session fills by name on the entry\'s own HTTPS site, cannot read it back, and is refused elsewhere');
    }finally{await request({op:'stop',session_id:session}).catch(()=>{})}

    // Edit keeps the value when the field is left empty; delete needs a confirmation.
    await click('[data-vault="e2e-login"] [data-action="edit"]');
    assert.equal(await evaluate(sid,"document.getElementById('vault-name').readOnly"),true);
    await fillForm({name:'e2e-login',sites:['https://example.com','https://example.org']});
    await click('#vault-save');
    await waitFor(()=>listed().find(e=>e.name==='e2e-login')?.sites.length===2,'entry edited',300);
    const check=(await request({op:'start',url:'https://example.com/'})).session_id;
    try{
      const run=code=>request({op:'exec',session_id:check,code});
      await run('await wait_for_load()');
      await run(`await js(\`(()=>{document.body.insertAdjacentHTML('beforeend','<input id="pw" type="password">');document.getElementById('pw').addEventListener('input',e=>{document.title='pw:'+e.target.value.length});return true})()\`)`);
      assert.equal((await run("await secure_fill({vault:'e2e-login',selector:'#pw'})")).value.filled,true);
      assert.equal((await run('await title()')).value,'pw:'+DUMMY.length,'the edit kept the saved value');
    }finally{await request({op:'stop',session_id:check}).catch(()=>{})}
    await evaluate(sid,`document.querySelector('[data-vault="e2e-text"] [data-action="delete"]').click()`);
    await new Promise(r=>setTimeout(r,1000));
    assert.equal(listed().length,2,'a script click deletes nothing');
    await click('[data-vault="e2e-text"] [data-action="delete"]');
    await waitFor(()=>listed().length===1,'entry deleted by the user',300);
    assert.match(dialogs.at(-1),/Delete "e2e-text"/);
    console.log('VAULT PASS: edit keeps the saved value, delete needs a trusted click and a confirmation');
  }finally{
    ws.removeEventListener('message',onDialog);
    ws.removeEventListener('message',failCommerce);
  }
  // A tab that a managed Session owns cannot read or change the Vault.
  const before=fs.readFileSync(vaultFile,'utf8');
  const sessionSid=await attach(first.target_id);
  await cdp('Page.navigate',{url:advance},sessionSid);
  await waitFor(()=>evaluate(sessionSid,"location.href.endsWith('/actions.html')&&document.readyState==='complete'"),'Advance in a Session tab');
  for(const [method,args] of [['vault.status',{}],['vault.request',{action:'vault-list'}],['vault.request',{action:'vault-delete',vault:{name:'e2e-login'}}]]){
    const answer=await evaluate(sessionSid,`chrome.runtime.sendMessage(${JSON.stringify({method,args})})`);
    assert.equal(answer.ok,false,method);
    assert.match(answer.error.message,/^The Vault can be changed only in a user-owned Advance tab$/);
  }
  assert.equal(fs.readFileSync(vaultFile,'utf8'),before,'a refused tab changes nothing');
  console.log('VAULT PASS: a managed Session tab is refused');
}
