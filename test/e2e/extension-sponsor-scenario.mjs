import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

export async function runSponsorScenario({attach, cdp, evaluate, first, request, waitFor, ws}) {
    const sid=await attach(first.target_id),base='https://webhelm-commerce-production.lalalic-48f.workers.dev';
    const statsUrl=base+'/api/v3/apps/webhelm/stats',slotUrl=base+'/api/v2/slot',imageUrl=base+'/fixture/banner.png',destination='https://example.com/';
    const houseUrl=base+'/api/v2/house-image?locale=en',houseSvg=fs.readFileSync(new URL('../../runtime/extension/ad-placeholder.svg',import.meta.url)).toString('base64');
    const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1WcAAAAASUVORK5CYII=';
    let hits=0,interceptionError,fixture=false,checkoutCalls=0,workerSid,advanceSid;
    const checkoutUrl=base+"/api/v3/apps/webhelm/ads/checkout";
    const listener=event=>{
      const msg=JSON.parse(event.data);if(msg.method!=='Fetch.requestPaused'||![sid,workerSid,advanceSid].includes(msg.sessionId))return;
      const {requestId,request:r}=msg.params;
      const respond=(type,body)=>cdp('Fetch.fulfillRequest',{requestId,responseCode:200,responseHeaders:[{name:'Content-Type',value:type},{name:'Access-Control-Allow-Origin',value:'*'}],body},msg.sessionId);
      try{
        if(r.url.endsWith('/ads/assign')){
          hits++;const day=new Date().toISOString().slice(0,10);
          const sponsor=fixture?{kind:'sponsor',imageUrl,destination,token:'fixture-test-token',day}:{kind:'house',imageUrl:houseUrl,destination:'https://webhelm.qili2.com/',day};
          respond('application/json',Buffer.from(JSON.stringify({sponsor,expiresAt:new Date(Date.now()+3600000).toISOString()})).toString('base64')).catch(e=>{interceptionError=e});return}
        if(r.url===checkoutUrl){checkoutCalls++;respond("application/json",Buffer.from(JSON.stringify({error:"test_no_checkout"})).toString("base64")).catch(e=>{interceptionError=e});return}
        if(r.url===statsUrl){
          assert.equal(r.method,'GET');assert.ok(!Object.keys(r.headers).some(k=>['cookie','authorization','referer'].includes(k.toLowerCase())));
          respond('application/json',Buffer.from(JSON.stringify({totalCalls:12345,totalUsers:87})).toString('base64')).catch(e=>{interceptionError=e});return
        }
        if(r.url===slotUrl.replace('/api/v2/slot','/api/v3/apps/webhelm/ads/catalog')){
          respond('application/json',Buffer.from(JSON.stringify({unitCents:2,minBudgetCents:500,maxBudgetCents:100000,billingEnabled:true,today:new Date().toISOString().slice(0,10)})).toString('base64')).catch(e=>{interceptionError=e});return
        }
        if(r.url===slotUrl){hits++;assert.ok(!Object.keys(r.headers).some(k=>['cookie','authorization','referer'].includes(k.toLowerCase())),'anonymous sponsor request');
          respond('application/json',Buffer.from(JSON.stringify({endsAt:new Date(Date.now()+3600000).toISOString(),sponsor:fixture?{imageUrl,destination}:null})).toString('base64')).catch(e=>{interceptionError=e});return
        }
        if(r.url===houseUrl){respond('image/svg+xml',houseSvg).catch(e=>{interceptionError=e});return}
        if(r.url===imageUrl){assert.ok(!Object.keys(r.headers).some(k=>['cookie','authorization','referer'].includes(k.toLowerCase())),'anonymous creative');respond('image/png',png).catch(e=>{interceptionError=e});return}
      }catch(e){interceptionError=e}
      cdp('Fetch.continueRequest',{requestId},msg.sessionId).catch(e=>{interceptionError=e});
    };
    ws.addEventListener('message',listener);
    await cdp('Fetch.enable',{patterns:[{urlPattern:checkoutUrl},{urlPattern:slotUrl},{urlPattern:imageUrl},{urlPattern:houseUrl},{urlPattern:statsUrl},{urlPattern:base+'/api/v3/apps/webhelm/ads/assign'},{urlPattern:slotUrl.replace('/api/v2/slot','/api/v3/apps/webhelm/ads/catalog')}]},sid);
    const worker=await waitFor(async()=>(await cdp('Target.getTargets')).targetInfos.find(t=>t.type==='service_worker'&&t.url.endsWith('/service-worker.mjs')),'Extension worker for Idle proxy');
    workerSid=await attach(worker.targetId);
    await cdp('Fetch.enable',{patterns:[{urlPattern:checkoutUrl},{urlPattern:slotUrl},{urlPattern:statsUrl},{urlPattern:slotUrl.replace('/api/v2/slot','/api/v3/apps/webhelm/ads/*')}]},workerSid);
    const stopped=await request({op:'stop',session_id:first.session_id});assert.equal(stopped.returned_to_idle,true);
    await cdp('Target.activateTarget',{targetId:first.target_id});
    await waitFor(()=>evaluate(sid,"document.title==='WebHelm · Idle' && !document.getElementById('sponsor-area').hidden && document.getElementById('sponsor-image').naturalWidth===840"),'official image without installation identity',150);
    assert.equal(hits,0,'no assignment without identity');
    console.log('HOUSE FALLBACK PASS: official SVG without installation identity.');
    // The isolated browser harness intentionally has no real installation
    // telemetry; seed only its in-memory test Extension identity via the
    // same daemon-owned RPC used for production ads.collect heartbeats.
    const seeded=await cdp('Runtime.evaluate',{expression:'globalThis.browserWorkspaceManagerRpc({method:"ads.collect",args:{installationId:"00000000-0000-4000-8000-000000000001",ack:[],localUsage:{todayCalls:0,totalCalls:0}}})',awaitPromise:true,returnByValue:true},workerSid);
    assert.equal(seeded.result?.value?.ok,true,'isolated extension advertisement identity configured');
    await cdp('Page.reload',{},sid);
    await cdp('Target.activateTarget',{targetId:first.target_id});
    await waitFor(()=>evaluate(sid,"document.title==='WebHelm · Idle' && !document.getElementById('sponsor-link')?.hidden && document.getElementById('sponsor-image').complete && document.getElementById('sponsor-image').naturalWidth===840"),'visible placeholder image',150);
    await waitFor(()=>hits>0,'anonymous production assignment request (fixture)',100);
    assert.equal(await evaluate(sid,"document.getElementById('sponsor-link').dataset.empty"),'true');
    assert.equal(await evaluate(sid,"document.getElementById('sponsor-link').href"),'https://webhelm.qili2.com/');
    assert.equal(await evaluate(sid,"document.getElementById('sponsor-link').target"),'_blank');
    assert.match(await evaluate(sid,"document.getElementById('sponsor-image').alt"),/Agents deliver/);
    console.log('PROMOTION PASS: default Idle placement promotes everyday Chrome use; no welcome tab or forced navigation.');

    await waitFor(()=>evaluate(sid,"!document.getElementById('global-stats').hidden && Number(document.getElementById('total-calls').textContent.replace(/[^0-9]/g,''))===12345 && document.getElementById('total-users').textContent==='87'"),'app-scoped public statistics fixture in Idle',150);
    console.log('STATS UI PASS: shared app endpoint, anonymous GET, formatted totals, real Chrome fixture.');
    assert.equal(await evaluate(sid,"!!document.getElementById('sponsor-title')||!!document.getElementById('sponsor-body')"),false);
    const dir=process.env.WEBHELM_USER_EVIDENCE_DIR;
    const save=async name=>{if(dir){fs.mkdirSync(dir,{recursive:true});const img=await cdp('Page.captureScreenshot',{format:'png'},sid);fs.writeFileSync(path.join(dir,name),Buffer.from(img.data,'base64'))}};
    await cdp('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false},sid);
    assert.equal(await evaluate(sid,"document.querySelectorAll('button,input,form,#reserve-panel').length"),0);
    await save('idle-placeholder-image.png');
    const advance=(await cdp('Target.createTarget',{url:'chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/actions.html'})).targetId;
    advanceSid=await attach(advance);
    await cdp('Fetch.enable',{patterns:[{urlPattern:checkoutUrl},{urlPattern:imageUrl},{urlPattern:base+'/api/v3/apps/webhelm/ads/catalog'}]},advanceSid);
    await cdp('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false},advanceSid);
    const ev=expression=>evaluate(advanceSid,expression);
    await waitFor(()=>ev("!!document.getElementById('sponsor-tab')?.onclick"),'Advance ready');
    await ev("document.getElementById('sponsor-tab').click()");
    await waitFor(()=>ev("!document.getElementById('sponsor-panel').hidden && document.getElementById('budget').textContent==='$10.00'"),'Sponsor tab and catalog',150);
    assert.equal(await ev("document.getElementById('pay').disabled"),true);
    assert.equal(await ev("document.querySelectorAll('#sponsor-panel h1,#usage-panel h1').length"),0);
    assert.match(await ev("document.querySelector('[data-i18n=sponsor_description]').textContent"),/Support WebHelm/);
    assert.match(await ev("document.getElementById('slot-status').textContent"),/Payments are not available yet/);
    assert.equal(await ev("document.getElementById('topup').title"),'USD 1 = 100 credits');
    assert.equal(await ev("document.getElementById('topup').disabled"),true);
    const saveSponsor=async name=>{if(dir){const img=await cdp('Page.captureScreenshot',{format:'png'},advanceSid);fs.writeFileSync(path.join(dir,name),Buffer.from(img.data,'base64'))}};
    // Select a real file in the input without sending it to any remote service.
    await ev(`(()=>{const file=new File([Uint8Array.from(atob(${JSON.stringify(png)}),c=>c.charCodeAt(0))],"test.png",{type:"image/png"});const dt=new DataTransfer();dt.items.add(file);const el=document.getElementById("image-file");el.files=dt.files;el.dispatchEvent(new Event("change"));})()`);
    await waitFor(()=>ev("document.getElementById('sponsor-image').dataset.preview==='true' && document.getElementById('sponsor-image').naturalWidth>0 && document.getElementById('budget').textContent==='$10.00'"),'same-slot image preview and pricing',150);
    assert.equal(await ev("(()=>{const p=document.getElementById('reserve-panel').getBoundingClientRect(),r=document.getElementById('sponsor-image').getBoundingClientRect();return p.left>=r.right && p.right<=innerWidth})()"),true);
    assert.equal(await ev("document.getElementById('pay').textContent.trim()"),'Top up');
    assert.equal(await ev("document.getElementById('pay').disabled"),true,'destination required');
    await ev(`(()=>{const e=document.getElementById('destination');e.value=${JSON.stringify(destination)};e.dispatchEvent(new Event('input'))})()`);
    const setQuantity=(days,persons)=>ev(`(()=>{const d=document.getElementById('days'),p=document.getElementById('persons');d.value=${days};p.value=${persons};p.dispatchEvent(new Event('input'));return [document.getElementById('budget').textContent,document.getElementById('pay').disabled]})()`);
    assert.deepEqual(await setQuantity(3,200),['$12.00',true]);
    assert.deepEqual(await setQuantity(1,100),['$2.00',true]);
    assert.deepEqual(await setQuantity(5,100),['$10.00',true]);
    const startValue=await ev("document.getElementById('start-day').value");
    const setStart=value=>ev(`(()=>{const d=document.getElementById('start-day');d.value=${JSON.stringify(value)};d.dispatchEvent(new Event('input'));return document.getElementById('pay').disabled})()`);
    assert.equal(await setStart(new Date(Date.parse(startValue+'T00:00:00Z')+5*86400000).toISOString().slice(0,10)),true);
    assert.equal(await setStart('2000-01-01'),true);
    assert.equal(await setStart(startValue),true);
    console.log('SPONSOR TAB PASS: image preview, right-side campaign panel, valid start and live budget.');
    await saveSponsor('advance-sponsor.png');
    // PNG with large ancillary chunk; the exact 5 MiB limit remains intact.
    const setFileSize=async size=>ev(`(()=>{const src=Uint8Array.from(atob(${JSON.stringify(png)}),c=>c.charCodeAt(0)),len=${size}-src.length-12,chunk=new Uint8Array(len+12),view=new DataView(chunk.buffer);view.setUint32(0,len);chunk.set([116,69,88,116,88,0],4);chunk.fill(65,10,chunk.length-4);let crc=0xffffffff;for(const b of chunk.subarray(4,-4)){crc^=b;for(let j=0;j<8;j++)crc=(crc>>>1)^(crc&1?0xedb88320:0)}view.setUint32(chunk.length-4,(crc^0xffffffff)>>>0);const file=new File([src.subarray(0,-12),chunk,src.subarray(-12)],"large.png",{type:"image/png"}),dt=new DataTransfer();dt.items.add(file);const el=document.getElementById("image-file");el.files=dt.files;el.dispatchEvent(new Event("change"));return file.size;})()`);
    const originalSrc=await ev("document.getElementById('sponsor-image').src");
    assert.equal(await setFileSize(5*1024*1024),5*1024*1024);
    await waitFor(()=>ev(`document.getElementById('sponsor-image').src!==${JSON.stringify(originalSrc)} && document.getElementById('sponsor-image').complete && document.getElementById('sponsor-image').naturalWidth>0 && document.getElementById('pay').disabled`),'5 MiB replacement',150);
    const validSrc=await ev("document.getElementById('sponsor-image').src");
    await setFileSize(5*1024*1024+1);
    await waitFor(()=>ev("document.getElementById('preview-status').textContent.includes('5 MB')"),'reject one byte over limit',150);
    assert.equal(await ev("document.getElementById('sponsor-image').src"),validSrc,'invalid replacement preserves valid draft');
    await ev(`(()=>{document.getElementById("use-url").click();document.getElementById("image-url").value=${JSON.stringify(imageUrl)};document.getElementById("preview-url").click()})()`);
    try{await waitFor(()=>ev(`document.getElementById('sponsor-image').src!==${JSON.stringify(validSrc)} && document.getElementById('sponsor-image').complete && document.getElementById('url-entry').hidden && document.getElementById('pay').disabled`),'HTTPS image URL preview',100)}catch(e){console.error('preview state',await ev("({status:document.getElementById('preview-status').textContent,slot:document.getElementById('slot-status').textContent,hidden:document.getElementById('url-entry').hidden,pay:document.getElementById('pay').disabled,src:document.getElementById('sponsor-image').src})"),interceptionError);throw e}
    await ev("document.getElementById('close-reserve').click()");
    await waitFor(()=>ev("document.getElementById('sponsor-image').dataset.preview==='false' && document.getElementById('pay').disabled"),'cancel restores placement',100);
    console.log('AD CREATIVE PASS: replacement and oversize handling, URL preview, cancel, no checkout sent.');
    fixture=true;await cdp("Target.activateTarget",{targetId:first.target_id});await cdp('Page.reload',{},sid);
    await waitFor(()=>evaluate(sid,"document.getElementById('sponsor-link')?.dataset.empty==='false' && document.getElementById('sponsor-image').complete && document.getElementById('sponsor-image').naturalWidth>0"),'approved image creative fixture',150);
    assert.equal(await evaluate(sid,"document.getElementById('sponsor-link').href"),destination);
    assert.equal(await evaluate(sid,"document.getElementById('sponsor-link').target"),'');
    assert.match(await evaluate(sid,"document.getElementById('sponsor-image').src"),/^blob:/);
    await save('idle-image-sponsor-fixture.png');
    assert.equal(await evaluate(sid,"document.querySelectorAll('button,input,form,#reserve-panel').length"),0);
    // Drafting on Advance must not mutate the currently served placement.
    await cdp('Target.activateTarget',{targetId:advance});
    await ev("document.getElementById('sponsor-tab').click()");
    await ev(`(()=>{const file=new File([Uint8Array.from(atob(${JSON.stringify(png)}),c=>c.charCodeAt(0))],"another.png",{type:"image/png"});const dt=new DataTransfer();dt.items.add(file);const el=document.getElementById("image-file");el.files=dt.files;el.dispatchEvent(new Event("change"));})()`);
    await waitFor(()=>ev("document.getElementById('sponsor-image').dataset.preview==='true'"),'separate draft',100);
    // Switch tabs inside Advance, draft must survive.
    await ev("document.getElementById('actions-tab').click();document.getElementById('sponsor-tab').click()");
    assert.equal(await ev("document.getElementById('sponsor-image').dataset.preview"),'true');
    await cdp('Target.activateTarget',{targetId:first.target_id});
    await waitFor(()=>evaluate(sid,`document.getElementById('sponsor-link').href===${JSON.stringify(destination)} && !document.getElementById('sponsor-area').hidden`),'live placement unaffected',150);
    await cdp('Fetch.disable',{},advanceSid);await cdp('Target.closeTarget',{targetId:advance});
    console.log('ISOLATION PASS: separate Sponsor draft; live placement remains untouched.');
    await cdp('Emulation.clearDeviceMetricsOverride',{},sid);
    // Use an owned temporary idle tab. A lease never displays a sponsor.
    const lease=await request({op:'start'});const leasedSid=await attach(lease.target_id);
    assert.equal(await evaluate(leasedSid,"!!document.getElementById('sponsor-link')&&!document.getElementById('sponsor-link').hidden"),false);
    await request({op:'stop',session_id:lease.session_id});
    await cdp('Fetch.disable',{},sid);await cdp('Fetch.disable',{},workerSid);ws.removeEventListener('message',listener);
    if(interceptionError)throw interceptionError;assert.equal(checkoutCalls,0);
    console.log('IMAGE SPONSOR PASS: production server assignment fixture, Advance reservation, synthetic approved image in real Chrome, anonymous raster fetch, direct link, lease hidden.');
  }
