import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {stageExtension,EXTENSION_ID} from '../../runtime/extension-manager.mjs';

export async function runCreditsScenario({attach, cdp, env, evaluate, first, mockPlatform, mockPlatforms, request, waitFor}) {
    const fixtureBundle=process.env.WEBHELM_TEST_BILLING_BUNDLE;
    const paidFixture=process.env.WEBHELM_TEST_PAID_ORDER_FILE;
    const dir=process.env.WEBHELM_USER_EVIDENCE_DIR;
    assert.equal((await request({op:'credits-status'})).available,false);
    assert.equal(fs.existsSync(path.join(env.WEBHELM_CONFIG_ROOT,'credits.sqlite3')),false);
    fs.writeFileSync(path.join(mockPlatform,'manifest.yaml'),`platform: e2e-platform
display_name: E2E Platform
description: Inspect and read fixture pages.
tags: [browser]
actions:
  free: actions/free.mjs
  publish:
    path: actions/free.mjs
    title: Publish fixture
    tags: [Publishing]
  three:
    path: actions/paid.mjs
    credits: 3
    title: Three credits
    description: Read the fixture page.
    fields:
      query:
        type: string
        description: Optional search text.
        max_chars: 120
    tags: [automation]
  seven:
    path: actions/paid.mjs
    credits: 7
  failure:
    path: actions/failure.mjs
    credits: 4
  expensive:
    path: actions/paid.mjs
    credits: 2000
`);
    fs.writeFileSync(path.join(mockPlatform,'actions','free.mjs'),"export async function run({helpers}){return helpers.page_info()}");
    fs.writeFileSync(path.join(mockPlatform,'actions','paid.mjs'),"export async function run({helpers}){await new Promise(r=>setTimeout(r,1500));return {...await helpers.page_info(),ok:true}}");
    fs.writeFileSync(path.join(mockPlatform,'actions','failure.mjs'),"export async function run(){throw Error('synthetic failure')}");
    const run=action=>request({op:'platform-run',platform:'e2e-platform',action,auto_session:true,url:'https://webhelm.qili2.com/docs',config:{}});
    await request({op:'stop',session_id:first.session_id});
    for(const action of ['free','three','seven','expensive']){
      const result=await run(action);assert.equal(result.result.ok,true,JSON.stringify(result));
      assert.equal(result.result.credits.charged,0,'Local Actions are always free');
    }
    assert.equal((await run('failure')).result.ok,false);
    assert.equal((await request({op:'credits-status'})).available,false);
    assert.equal(fs.existsSync(path.join(env.WEBHELM_CONFIG_ROOT,'credits.sqlite3')),false);
    const target=await cdp('Target.createTarget',{url:`chrome-extension://${EXTENSION_ID}/actions.html`});
    const sid=await attach(target.targetId);
    await waitFor(()=>evaluate(sid,"document.getElementById('balance')?.textContent==='—' && !document.getElementById('reload').disabled"),'wallet absent without Official pack',180);
    await evaluate(sid,"document.getElementById('usage-tab').click()");
    await waitFor(()=>evaluate(sid,"!document.getElementById('usage-panel').hidden && !document.getElementById('usage-refresh').disabled"),'Usage independent of Billing',180);
    assert.ok(await evaluate(sid,"document.getElementById('topup').disabled && !!document.getElementById('statistics-note')"));
    assert.equal(await evaluate(sid,"!!document.querySelector('#stats-consent,#ads-stats-consent')"),false);
    assert.equal((await request({op:'stats-status'})).enabled,false);
    console.log('NO PACK PASS: free Local Actions run in real Chrome, no wallet is created, Statistics UI remains available.');
    if(fixtureBundle){
      // Only a privately built signed fixture; never install an unsigned billing provider.
      const manifest=JSON.parse(fs.readFileSync(path.join(fixtureBundle,'manifest.json'),'utf8'));
      assert.ok(manifest.manifests['billing-fixture']);
      const base=path.join(env.WEBHELM_PACKS_HOME,'webhelm-actions'),dest=path.join(base,'versions',manifest.version);
      fs.mkdirSync(dest,{recursive:true});
      for(const name of ['official-actions.mjs','manifest.json','manifest.sig'])fs.copyFileSync(path.join(fixtureBundle,name),path.join(dest,name));
      fs.symlinkSync(dest,path.join(base,'current'),'dir');
      if(paidFixture){
        // Preserve the optional real receipt acceptance without touching a live user wallet.
        const {DatabaseSync}=await import('node:sqlite');
        const fixture=JSON.parse(fs.readFileSync(paidFixture,'utf8'));
        const db=new DatabaseSync(path.join(env.WEBHELM_CONFIG_ROOT,'credits.sqlite3'));
        db.exec("CREATE TABLE wallet(id TEXT PRIMARY KEY,balance INTEGER NOT NULL); CREATE TABLE pending_topups(id TEXT PRIMARY KEY,cents INTEGER NOT NULL,state TEXT NOT NULL DEFAULT 'pending');");
        db.prepare('INSERT INTO wallet VALUES(?,0)').run(fixture.walletId);
        db.prepare('INSERT INTO pending_topups(id,cents) VALUES(?,500)').run(fixture.id);db.close();
      }
      const initial=paidFixture?1500:1000;
      await evaluate(sid,"document.getElementById('usage-refresh').click()");
      await waitFor(()=>evaluate(sid,`document.getElementById('balance')?.textContent===${JSON.stringify(String(initial))} && !document.getElementById('usage-refresh').disabled`),'signed wallet readback and optional receipt',250);
      const paid=action=>request({op:'platform-run',platform:'billing-fixture',action,auto_session:true,url:'about:blank',config:{}});
      const free=await paid('free');assert.equal(free.result.ok,true);assert.equal(free.result.credits.charged,0);
      const pending=paid('three');await sleep(300);
      assert.equal((await request({op:'credits-status'})).balance,initial);
      const three=await pending;assert.equal(three.result.ok,true,JSON.stringify(three));assert.equal(three.result.credits.charged,3);
      assert.equal((await paid('seven')).result.credits.charged,7);
      assert.equal((await paid('failure')).result.ok,false);
      assert.equal((await paid('expensive')).result.ok,false);
      assert.equal((await paid('ambiguous')).result.credits.charged,0);
      const wallet=await request({op:'credits-status'});
      assert.equal(wallet.balance,initial-10);
      assert.equal(wallet.history.filter(x=>x.state==='completed').reduce((n,x)=>n+x.credits,0),10);
      assert.equal(wallet.history.find(x=>x.action==='failure').state,'released');
      assert.equal(wallet.history.find(x=>x.action==='ambiguous').state,'released');
      assert.ok(!wallet.history.some(x=>x.action==='expensive'||x.action==='free'));
      await evaluate(sid,"document.getElementById('usage-refresh').click()");
      await waitFor(()=>evaluate(sid,`document.getElementById('balance')?.textContent===${JSON.stringify(String(initial-10))} && document.getElementById('usage-credits').textContent==='10' && document.getElementById('usage-runs').textContent==='2' && !document.getElementById('usage-refresh').disabled`),'signed wallet and paid usage UI',180);
      assert.ok(await evaluate(sid,"document.getElementById('history').innerText.includes('billing-fixture/seven')"));
      const {DatabaseSync}=await import('node:sqlite');
      const db=new DatabaseSync(path.join(env.WEBHELM_CONFIG_ROOT,'credits.sqlite3'));
      db.exec('UPDATE wallet SET balance=999999');
      assert.equal((await paid('three')).result.ok,false);
      assert.equal((await run('free')).result.ok,true,'wallet tampering must not affect Local Actions');
      db.prepare('UPDATE wallet SET balance=?').run(initial-10);db.close();
      assert.equal((await request({op:'credits-status'})).balance,initial-10);
      if(dir){fs.mkdirSync(dir,{recursive:true});const image=await cdp('Page.captureScreenshot',{format:'png'},sid);fs.writeFileSync(path.join(dir,'private-billing-ui.png'),Buffer.from(image.data,'base64'));}
      fs.unlinkSync(path.join(base,'current'));
      console.log('SIGNED BILLING PASS: real Chrome, validated success debits, failure/insufficient/ambiguous do not debit, SQLite tampering blocks paid Action only.');
    }else if(paidFixture)throw Error('WEBHELM_TEST_PAID_ORDER_FILE requires a signed WEBHELM_TEST_BILLING_BUNDLE');
    await cdp('Target.closeTarget',{targetId:target.targetId});
    const menu=await cdp('Target.createTarget',{url:`chrome-extension://${EXTENSION_ID}/popup.html`});
    const menuSid=await attach(menu.targetId);
    await waitFor(()=>evaluate(menuSid,"!!document.querySelector('a[href=\"actions.html\"]')"),'Actions menu');
    await evaluate(menuSid,"document.querySelector('a[href=\"actions.html\"]').click()");
    const catalog=await waitFor(async()=>(await cdp('Target.getTargets')).targetInfos.find(t=>t.type==='page'&&t.url===`chrome-extension://${EXTENSION_ID}/actions.html`),'catalog opened');
    const catalogSid=await attach(catalog.targetId);
    await waitFor(()=>evaluate(catalogSid,"document.querySelectorAll('#results .platform-card').length>=2 && !document.getElementById('loading-state').hidden && !document.getElementById('loading-spinner').hidden"),'cached catalog visible while refreshing',100);
    console.log('ADVANCE CACHE PASS: previous catalog rendered while loading, before live refresh finished.');

    try{await waitFor(()=>evaluate(catalogSid,"document.querySelectorAll('#results .platform-card').length>=2 && !document.getElementById('reload').disabled"),'grouped installed platforms',250)}
    catch(e){console.error('Advance state:',await evaluate(catalogSid,"({count:document.getElementById('count')?.textContent,status:document.getElementById('status')?.textContent,busy:document.getElementById('reload')?.disabled,rows:document.querySelectorAll('.action-row').length})"));throw e}
    const state=()=>evaluate(catalogSid,"document.querySelectorAll('#results .platform-card').length");
    const source=value=>evaluate(catalogSid,`(()=>{const b=[...document.querySelectorAll('#action-filters [data-source]')].find(b=>b.dataset.source===${JSON.stringify(value)});if(!b)throw Error('missing source');b.click();return b.getAttribute('aria-pressed')})()`);
    const tag=value=>evaluate(catalogSid,`(()=>{const b=[...document.querySelectorAll('#tags button')].find(b=>b.dataset.tag===${JSON.stringify(value)});if(!b)throw Error('missing tag');b.click();return b.getAttribute('aria-pressed')})()`);
    const search=value=>evaluate(catalogSid,`(()=>{const e=document.getElementById('search');e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('input',{bubbles:true}))})()`);
    const openCard=platform=>evaluate(catalogSid,`document.querySelector(${JSON.stringify('[data-platform='+platform+'] .platform-head')}).click()`);
    const closeCard=()=>evaluate(catalogSid,"document.getElementById('close-platform-dialog').click()");
    const modalText=()=>evaluate(catalogSid,"document.getElementById('platform-dialog-actions').innerText");
    assert.ok(await state()>=2);
    assert.equal(await evaluate(catalogSid,"document.querySelector('[data-platform=e2e-platform] .platform-description').textContent"),"Inspect and read fixture pages.");
    // The floating loader must not occupy any layout space. A real
    // refresh should not move existing cards or search/filter controls.
    const layout=()=>evaluate(catalogSid,"JSON.stringify(['#search','#action-filters','#tags','#results'].map(q=>{const r=document.querySelector(q).getBoundingClientRect();return [r.x,r.y,r.width]}))");
    const settledLayout=await layout();
    await evaluate(catalogSid,"document.getElementById('reload').click()");
    await waitFor(()=>evaluate(catalogSid,"!document.getElementById('loading-state').hidden && document.getElementById('reload').disabled"),'loading indicator during refresh',100);
    assert.equal(await layout(),settledLayout,'loading must not move catalog');
    assert.equal(await evaluate(catalogSid,"getComputedStyle(document.getElementById('loading-state')).position"),'fixed');
    assert.equal(await evaluate(catalogSid,"getComputedStyle(document.getElementById('loading-state')).pointerEvents"),'none');
    await waitFor(()=>evaluate(catalogSid,"!document.getElementById('reload').disabled"),'stable layout refresh complete',250);
    assert.equal(await layout(),settledLayout,'settling must not move catalog');
    assert.equal(await evaluate(catalogSid,"document.getElementById('loading-state').getBoundingClientRect().height"),0);
    console.log('STABLE LOADING PASS: same search, tabs and grid geometry before, during and after refresh.');
    assert.deepEqual(await evaluate(catalogSid,"[...document.querySelectorAll('#action-filters [data-source]')].map(e=>e.dataset.source)"),['','Official','Local','Public']);
    assert.deepEqual(await evaluate(catalogSid,"[...document.querySelectorAll('#action-filters button')].map(e=>e.dataset.source??e.dataset.workflow)"),['','Official','Local','publish','ai-automation','content-creation','Public']);
    assert.equal(await evaluate(catalogSid,"!!document.querySelector('#tags [data-tag=Official],#tags [data-tag=Local],#tags [data-tag=Public]')"),false);
    assert.equal(await source('Local'),'true');
    assert.equal(await evaluate(catalogSid,"document.getElementById('publish-filter').textContent"),'Publish (1)');
    await evaluate(catalogSid,"document.getElementById('publish-filter').click()");
    assert.equal(await state(),1);
    await openCard('e2e-platform');
    assert.match(await modalText(),/Publish fixture/);
    assert.doesNotMatch(await modalText(),/Three credits/);
    await closeCard();
    assert.equal(await tag('automation'),'true');assert.equal(await state(),0);
    await tag('');
    await evaluate(catalogSid,"document.getElementById('publish-filter').click()");
    await source('');
    console.log('SOURCE AND PUBLISH FILTER PASS: independent source, workflow and category filters.');
    assert.equal(await evaluate(catalogSid,"!!document.querySelector('#tags [data-tag=Override]')"),false);
    assert.equal(await evaluate(catalogSid,"document.querySelectorAll('#results .action-row').length"),0);
    assert.equal(await tag('automation'),'true');
    assert.equal(await state(),1);
    await openCard('e2e-platform');
    assert.equal(await evaluate(catalogSid,"document.getElementById('platform-dialog').open"),true);
    assert.match(await modalText(),/Three credits/);
    assert.match(await modalText(),/Read the fixture page/);
    await evaluate(catalogSid,"document.querySelector('#platform-dialog .action-parameters').open=true");
    assert.match(await modalText(),/Optional search text/);
    assert.match(await modalText(),/max_chars: 120/);
    assert.ok(await evaluate(catalogSid,"[...document.querySelectorAll('#platform-dialog button')].some(b=>b.title.endsWith(' --help'))"));
    console.log('ACTION CONTRACT PASS: local manifest title, description, parameter bounds and help command rendered in real Chrome.');
    assert.doesNotMatch(await modalText(),/7 credits/);
    assert.ok(await evaluate(catalogSid,"[...document.querySelectorAll('#platform-dialog .card-tags')].every(e=>e.children.length<=3)"));
    await closeCard();
    assert.equal(await tag('browser'),'true');
    assert.equal(await state(),1);
    await search('seven');assert.equal(await state(),1);
    await search('not-a-real-platform');assert.equal(await state(),0);
    await search('');await tag('');
    assert.ok(await state()>=2);
    // Run the real official GitHub install when the public distribution is
    // available. A separate explicit local-only flag is used for offline
    // local-credit/UI regressions; never misreport it as official acceptance.
    if(process.env.WEBHELM_LOCAL_REGISTRY_ONLY!=='1'){
      await source('Official');
      const packButton=p=>"[data-pack=webhelm-actions][data-registry=Official][data-pack-platform="+p+"]";
      const buttonText=p=>evaluate(catalogSid,`document.querySelector(${JSON.stringify(packButton(p))})?.textContent?.split(' ')[0]`);
      const clickPack=p=>evaluate(catalogSid,`document.querySelector(${JSON.stringify(packButton(p))}).click()`);
      const waitPack=async(p,label,why)=>waitFor(async()=>await buttonText(p)===label&&await evaluate(catalogSid,"!document.getElementById('reload').disabled"),why,600);
      try{await waitFor(()=>evaluate(catalogSid,"[...document.querySelectorAll('#results .platform-mark')].length===11 && [...document.querySelectorAll('#results .platform-mark')].every(e=>e.tagName==='IMG'&&e.complete&&e.naturalWidth>0&&e.src.startsWith(chrome.runtime.getURL('icons/platform-logos/')))"),'all 11 bundled official platform logos loaded',150);}catch(e){console.error("Official catalog/logo state:",await evaluate(catalogSid,"({status:document.getElementById('status').textContent,cardCount:document.querySelectorAll('.platform-card').length,logos:[...document.querySelectorAll('.platform-mark')].map(x=>({src:x.src,complete:x.complete,width:x.naturalWidth}))})"));throw e}
      assert.equal(await evaluate(catalogSid,"document.querySelector('[data-platform=capcut] .platform-mark').alt"),'');
      await source('');await tag('');
      assert.equal(await evaluate(catalogSid,"!!document.querySelector('[data-platform=e2e-platform] .platform-mark')"),false);
      await source('Official');
      console.log('PLATFORM LOGOS PASS: 11 bundled site favicons loaded in real Chrome; custom unknown platforms have no icon.');
      const cardLayout=()=>evaluate(catalogSid,"[...document.querySelectorAll('#results .platform-card')].map(c=>({height:c.getBoundingClientRect().height,footer:c.getBoundingClientRect().bottom-c.querySelector('.platform-footer').getBoundingClientRect().bottom,labels:[...c.querySelectorAll('.platform-source')].map(x=>x.dataset.source),text:c.innerText}))");
      const cards=await cardLayout();
      assert.equal(new Set(cards.map(c=>c.height)).size,1,'all cards same height');
      assert.equal(new Set(cards.map(c=>c.footer)).size,1,'all card footers aligned');
      assert.ok(cards.every(c=>c.labels.includes('Official')));
      assert.ok(cards.every(c=>!/Available to install|Local customization|WebHelm Official Actions/.test(c.text)));
      assert.match(await evaluate(catalogSid,"document.querySelector('[data-platform=capcut] .platform-description').textContent"),/generate images or videos/);
      assert.equal(await buttonText('capcut'),'Install');
      await clickPack('capcut');await waitPack('capcut','Remove','install only capcut');
      assert.equal(await buttonText('youtube'),'Install');
      assert.equal(await evaluate(catalogSid,"document.getElementById('platform-dialog').open"),false);
      assert.ok(fs.existsSync(path.join(env.WEBHELM_PACKS_HOME,'webhelm-actions','current','manifest.json')));
      await clickPack('youtube');await waitPack('youtube','Remove','enable youtube using existing verified download');
      // The official read-only YouTube inspector safely reports blocked/login
      // in a fresh unauthenticated profile. Never upload or publish content.
      const runInspect=()=>request({op:'platform-run',platform:'youtube',action:'inspect',auto_session:true,url:'https://studio.youtube.com/',config:{}});
      const official=await runInspect();assert.equal(official.result.ok,true);assert.ok(official.result.value.status);
      const custom=path.join(mockPlatforms,'youtube');
      fs.mkdirSync(path.join(custom,'actions'),{recursive:true});
      fs.writeFileSync(path.join(custom,'manifest.yaml'),'platform: youtube\nactions:\n  inspect: actions/custom.mjs\n  extra: actions/extra.mjs\n');
      fs.writeFileSync(path.join(custom,'actions','custom.mjs'),"export default async()=>({source:'local-override'})");
      fs.writeFileSync(path.join(custom,'actions','extra.mjs'),"export default async()=>({source:'local-extra'})");
      assert.equal((await runInspect()).result.value.source,'local-override');
      await source('');await tag('');await evaluate(catalogSid,"document.getElementById('reload').click()");
      await waitFor(()=>evaluate(catalogSid,"!document.getElementById('reload').disabled"),'override refresh finished',250);
      await openCard('youtube');assert.match(await modalText(),/Override/);await closeCard();
      assert.deepEqual(await evaluate(catalogSid,"[...document.querySelectorAll('[data-platform=youtube] .platform-source')].map(e=>e.dataset.source)"),['Official','Local']);
      const mixedCards=await cardLayout();assert.equal(new Set(mixedCards.map(c=>c.height)).size,1);
      console.log('CARD LAYOUT PASS: uniform card heights, aligned footers, compact source labels, no redundant availability/repository text.');

      assert.equal(await evaluate(catalogSid,"document.querySelectorAll('[data-platform=youtube]').length"),1);
      fs.writeFileSync(path.join(custom,'manifest.yaml'),'platform: youtube\nactions:\n  extra: actions/extra.mjs\n');
      const restored=await runInspect();assert.equal(restored.result.ok,true);assert.ok(restored.result.value.status);
      await evaluate(catalogSid,"document.getElementById('reload').click()");
      await waitFor(()=>evaluate(catalogSid,"!document.getElementById('reload').disabled"),'fallback refresh finished',250);
      await openCard('youtube');assert.match(await modalText(),/Official/);await closeCard();
      await waitFor(()=>evaluate(catalogSid,"!document.getElementById('reload').disabled"),'catalog refresh finished',250);
      await evaluate(catalogSid,"window.confirm=()=>true");
      await clickPack('youtube');await waitPack('youtube','Install','remove only youtube; local partial coverage');
      assert.equal(await buttonText('capcut'),'Remove');
      assert.ok(fs.existsSync(path.join(env.WEBHELM_PACKS_HOME,'webhelm-actions','current')));
      await openCard('youtube');assert.match(await modalText(),/Local/);await closeCard();
      await openCard('capcut');assert.match(await modalText(),/Official/);await closeCard();
      await clickPack('youtube');await waitPack('youtube','Remove','re-enable youtube without disturbing capcut');
      assert.equal(await buttonText('capcut'),'Remove');
      // Complete local checkout coverage: no misleading Install or destructive
      // Remove after the downloaded source is disabled. Test in Official tab
      // and after filtering by a local Action.
      const installedManifest=path.join(env.WEBHELM_PACKS_HOME,'webhelm-actions','current','manifest.json');
      const officialNames=Object.keys(JSON.parse(fs.readFileSync(installedManifest,'utf8')).manifests.youtube.actions);
      const localManifest='platform: youtube\nactions:\n'+officialNames.map(n=>'  '+n+': actions/custom.mjs').join('\n')+'\n';
      fs.writeFileSync(path.join(custom,'manifest.yaml'),localManifest);
      await evaluate(catalogSid,"document.getElementById('reload').click()");
      await waitFor(()=>evaluate(catalogSid,"!document.getElementById('reload').disabled"),'full local coverage refresh',250);
      await clickPack('youtube');
      const localRemove="[data-registry=Local][data-pack-platform=youtube]";
      await waitFor(()=>evaluate(catalogSid,`!document.getElementById('reload').disabled && !document.querySelector(${JSON.stringify(packButton('youtube'))}) && !!document.querySelector(${JSON.stringify(localRemove)})`),'full local coverage; remove only downloaded source',600);
      await source('Official');assert.equal(await buttonText('youtube'),undefined);
      assert.equal(await evaluate(catalogSid,`document.querySelector(${JSON.stringify(localRemove)}).textContent`),'Remove');
      assert.equal(await evaluate(catalogSid,"document.querySelector('[data-platform=youtube] .platform-heading p').textContent"),officialNames.length+' actions');
      assert.equal(fs.readFileSync(path.join(custom,'manifest.yaml'),'utf8'),localManifest);
      assert.equal((await runInspect()).result.value.source,'local-override');
      await source('');await tag('');await search('youtube');assert.equal(await buttonText('youtube'),undefined);await search('');
      await evaluate(catalogSid,`window.confirm=()=>false;document.querySelector(${JSON.stringify(localRemove)}).click()`);
      assert.ok(fs.existsSync(custom),'cancel preserves local folder');
      await evaluate(catalogSid,`window.confirm=()=>true;document.querySelector(${JSON.stringify(localRemove)}).click()`);
      await waitPack('youtube','Install','delete only local fixture folder');
      assert.equal(fs.existsSync(custom),false);assert.ok(fs.existsSync(installedManifest));
      assert.equal(await buttonText('capcut'),'Remove');
      console.log('LOCAL COVERAGE PASS: explicit local removal deletes only its fixture folder, leaves Official cache and other platforms intact.');
      console.log('OFFICIAL GITHUB PASS: actual download, read-only browser execution, local override, remove and verified reinstall.');
    }else console.log('LOCAL-ONLY REGRESSION: official download not tested.');
    await source('Local');
    await evaluate(catalogSid,"window.confirm=()=>false;document.querySelector('[data-registry=Local][data-pack-platform=e2e-platform]').click()");
    assert.ok(fs.existsSync(mockPlatform));
    // The actual fixture is needed for later keep-alive tests; use a separate
    // temporary platform to exercise permanent deletion through the UI.
    const deleteFixture=path.join(mockPlatforms,'delete-fixture');
    fs.mkdirSync(path.join(deleteFixture,'actions'),{recursive:true});
    fs.writeFileSync(path.join(deleteFixture,'manifest.yaml'),'platform: delete-fixture\nactions:\n  inspect: actions/inspect.mjs\n');
    fs.writeFileSync(path.join(deleteFixture,'actions','inspect.mjs'),'export default async()=>true');
    await evaluate(catalogSid,"document.getElementById('reload').click()");
    await waitFor(()=>evaluate(catalogSid,"!document.getElementById('reload').disabled && !!document.querySelector('[data-registry=Local][data-pack-platform=delete-fixture]')"),'local removal fixture visible',250);
    await evaluate(catalogSid,"window.confirm=()=>true;document.querySelector('[data-registry=Local][data-pack-platform=delete-fixture]').click()");
    await waitFor(()=>evaluate(catalogSid,"!document.getElementById('reload').disabled && !document.querySelector('[data-platform=delete-fixture]')"),'local fixture removed',400);
    assert.equal(fs.existsSync(deleteFixture),false);assert.ok(fs.existsSync(mockPlatform));
    console.log('LOCAL REMOVE PASS: confirmation cancels deletion; confirmed removal deletes only selected local folder.');
    assert.equal(await evaluate(catalogSid,"!!document.querySelector('#tags [data-tag=Public]')"),false);assert.equal(await source(''),'true');assert.equal(await tag(''),'true');
    await evaluate(catalogSid,"for(const d of document.querySelectorAll('.platform-card details'))d.open=false");
    if(dir){const image=await cdp('Page.captureScreenshot',{format:'png'},catalogSid);fs.writeFileSync(path.join(dir,'marketplace-platform-cards.png'),Buffer.from(image.data,'base64'));}
    await cdp('Target.closeTarget',{targetId:catalog.targetId});await cdp('Target.closeTarget',{targetId:menu.targetId});
    console.log('MARKETPLACE PASS: toolbar entry, one card per platform, tag tabs, search, modal Action details and prices.');
    console.log('CREDITS/STATISTICS SEPARATION PASS');
  }
