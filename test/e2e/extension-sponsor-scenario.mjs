import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

export async function runSponsorScenario({attach, cdp, evaluate, first, request, waitFor, ws}) {
    const sid=await attach(first.target_id),base='https://webhelm-commerce-v2-staging.lalalic-48f.workers.dev';
    const statsUrl=base+'/api/v3/apps/webhelm/stats',slotUrl=base+'/api/v2/slot',imageUrl=base+'/fixture/banner.png',destination='https://example.com/';
    const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1WcAAAAASUVORK5CYII=';
    let hits=0,interceptionError,fixture=false,checkoutCalls=0,workerSid;
    const checkoutUrl=base+"/api/v3/apps/webhelm/ads/checkout";
    const listener=event=>{
      const msg=JSON.parse(event.data);if(msg.method!=='Fetch.requestPaused'||![sid,workerSid].includes(msg.sessionId))return;
      const {requestId,request:r}=msg.params;
      const respond=(type,body)=>cdp('Fetch.fulfillRequest',{requestId,responseCode:200,responseHeaders:[{name:'Content-Type',value:type},{name:'Access-Control-Allow-Origin',value:'*'}],body},msg.sessionId);
      try{
        if(r.url.endsWith('/ads/assign')){respond('application/json',Buffer.from(JSON.stringify({sponsor:null})).toString('base64')).catch(e=>{interceptionError=e});return}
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
        if(r.url===imageUrl){assert.ok(!Object.keys(r.headers).some(k=>['cookie','authorization','referer'].includes(k.toLowerCase())),'anonymous creative');respond('image/png',png).catch(e=>{interceptionError=e});return}
      }catch(e){interceptionError=e}
      cdp('Fetch.continueRequest',{requestId},msg.sessionId).catch(e=>{interceptionError=e});
    };
    ws.addEventListener('message',listener);
    await cdp('Fetch.enable',{patterns:[{urlPattern:checkoutUrl},{urlPattern:slotUrl},{urlPattern:imageUrl},{urlPattern:statsUrl},{urlPattern:slotUrl.replace('/api/v2/slot','/api/v3/apps/webhelm/ads/catalog')}]},sid);
    const worker=await waitFor(async()=>(await cdp('Target.getTargets')).targetInfos.find(t=>t.type==='service_worker'&&t.url.endsWith('/service-worker.mjs')),'Extension worker for Idle proxy');
    workerSid=await attach(worker.targetId);
    await cdp('Fetch.enable',{patterns:[{urlPattern:checkoutUrl},{urlPattern:slotUrl},{urlPattern:statsUrl},{urlPattern:slotUrl.replace('/api/v2/slot','/api/v3/apps/webhelm/ads/*')}]},workerSid);
    const stopped=await request({op:'stop',session_id:first.session_id});assert.equal(stopped.returned_to_idle,true);
    await cdp('Target.activateTarget',{targetId:first.target_id});
    await waitFor(()=>evaluate(sid,"document.title==='WebHelm · Idle' && !document.getElementById('sponsor-link')?.hidden && document.getElementById('sponsor-image').complete"),'visible placeholder image',150);
    await waitFor(()=>hits>0,'anonymous staging slot request (fixture)',100);
    assert.equal(await evaluate(sid,"document.getElementById('sponsor-link').dataset.empty"),'true');
    assert.equal(await evaluate(sid,"document.getElementById('sponsor-link').href"),'https://webhelm.qili2.com/');
    assert.equal(await evaluate(sid,"document.getElementById('sponsor-link').target"),'_blank');
    assert.match(await evaluate(sid,"document.getElementById('sponsor-image').alt"),/Mission-first agents work/);
    console.log('PROMOTION PASS: default Idle placement promotes everyday Chrome use; no welcome tab or forced navigation.');

    await waitFor(()=>evaluate(sid,"!document.getElementById('global-stats').hidden && Number(document.getElementById('total-calls').textContent.replace(/[^0-9]/g,''))===12345 && document.getElementById('total-users').textContent==='87'"),'app-scoped public statistics fixture in Idle',150);
    console.log('STATS UI PASS: shared app endpoint, anonymous GET, formatted totals, real Chrome fixture.');
    assert.equal(await evaluate(sid,"!!document.getElementById('sponsor-title')||!!document.getElementById('sponsor-body')"),false);
    const dir=process.env.WEBHELM_USER_EVIDENCE_DIR;
    const save=async name=>{if(dir){fs.mkdirSync(dir,{recursive:true});const img=await cdp('Page.captureScreenshot',{format:'png'},sid);fs.writeFileSync(path.join(dir,name),Buffer.from(img.data,'base64'))}};
    await cdp('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false},sid);
    const geometry=()=>evaluate(sid,"JSON.stringify((()=>{const e=document.getElementById('sponsor-image'),r=e.getBoundingClientRect();return [r.x+r.width/2,r.width,getComputedStyle(e).objectFit,getComputedStyle(e).maxHeight]})())");
    const normalGeometry=await geometry();
    assert.equal(await evaluate(sid,"document.querySelectorAll('dialog').length"),0);
    assert.equal(await evaluate(sid,"document.getElementById('reserve-panel').hidden"),true);
    await save('idle-placeholder-image.png');
    const hover=await evaluate(sid,"(()=>{const r=document.getElementById('sponsor-area').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
    await cdp('Input.dispatchMouseEvent',{type:'mouseMoved',...hover},sid);
    await waitFor(()=>evaluate(sid,"Number(getComputedStyle(document.getElementById('upload-actions')).opacity)>.99"),'hover upload button',80);
    assert.equal(await geometry(),normalGeometry);
    assert.equal(await evaluate(sid,"getComputedStyle(document.getElementById('upload-actions')).position"),'absolute');
    const before=(await cdp('Target.getTargets')).targetInfos.filter(t=>t.type==='page').length;
    // Select a real file in the input without sending it to any remote service.
    await evaluate(sid,`(()=>{const file=new File([Uint8Array.from(atob(${JSON.stringify(png)}),c=>c.charCodeAt(0))],"test.png",{type:"image/png"});const dt=new DataTransfer();dt.items.add(file);const el=document.getElementById("image-file");el.files=dt.files;el.dispatchEvent(new Event("change"));})()`);
    await waitFor(()=>evaluate(sid,"!document.getElementById('reserve-panel').hidden && document.getElementById('sponsor-link').dataset.preview==='true' && document.getElementById('sponsor-image').naturalWidth>0 && document.getElementById('budget').textContent==='$10.00'"),'same-slot image preview and pricing',150);
    await cdp('Input.dispatchMouseEvent',{type:'mouseMoved',x:0,y:0},sid);
    assert.equal((await cdp('Target.getTargets')).targetInfos.filter(t=>t.type==='page').length,before);
    assert.equal(await geometry(),normalGeometry,'inline panel must not change actual image width or horizontal center');
    assert.equal(await evaluate(sid,"getComputedStyle(document.getElementById('reserve-panel')).position"),'fixed');
    assert.equal(await evaluate(sid,"(()=>{const p=document.getElementById('reserve-panel').getBoundingClientRect(),r=document.getElementById('sponsor-image').getBoundingClientRect();return p.left>=r.right && p.right<=innerWidth})()"),true);
    assert.equal(await evaluate(sid,"document.getElementById('pay').textContent.trim()"),'Top up');
    assert.equal(await evaluate(sid,"document.getElementById('pay').disabled"),true,'destination required');
    await evaluate(sid,`(()=>{const e=document.getElementById('destination');e.value=${JSON.stringify(destination)};e.dispatchEvent(new Event('input'))})()`);
    const setQuantity=(days,persons)=>evaluate(sid,`(()=>{const d=document.getElementById('days'),p=document.getElementById('persons');d.value=${days};p.value=${persons};p.dispatchEvent(new Event('input'));return [document.getElementById('budget').textContent,document.getElementById('pay').disabled]})()`);
    assert.deepEqual(await setQuantity(3,200),['$12.00',false]);
    assert.deepEqual(await setQuantity(1,100),['$2.00',true]);
    assert.deepEqual(await setQuantity(5,100),['$10.00',false]);
    const startValue=await evaluate(sid,"document.getElementById('start-day').value");
    const setStart=value=>evaluate(sid,`(()=>{const d=document.getElementById('start-day');d.value=${JSON.stringify(value)};d.dispatchEvent(new Event('input'));return document.getElementById('pay').disabled})()`);
    assert.equal(await setStart(new Date(Date.parse(startValue+'T00:00:00Z')+5*86400000).toISOString().slice(0,10)),false);
    assert.equal(await setStart('2000-01-01'),true);
    assert.equal(await setStart(startValue),false);
    console.log('INLINE EDITOR PASS: hover upload, original image element and geometry, fixed right panel, valid start and live budget.');
    await save('inline-ad-reservation.png');
    // PNG with large ancillary chunk; the exact 5 MiB limit remains intact.
    const setFileSize=async size=>evaluate(sid,`(()=>{const src=Uint8Array.from(atob(${JSON.stringify(png)}),c=>c.charCodeAt(0)),len=${size}-src.length-12,chunk=new Uint8Array(len+12),view=new DataView(chunk.buffer);view.setUint32(0,len);chunk.set([116,69,88,116,88,0],4);chunk.fill(65,10,chunk.length-4);let crc=0xffffffff;for(const b of chunk.subarray(4,-4)){crc^=b;for(let j=0;j<8;j++)crc=(crc>>>1)^(crc&1?0xedb88320:0)}view.setUint32(chunk.length-4,(crc^0xffffffff)>>>0);const file=new File([src.subarray(0,-12),chunk,src.subarray(-12)],"large.png",{type:"image/png"}),dt=new DataTransfer();dt.items.add(file);const el=document.getElementById("image-file");el.files=dt.files;el.dispatchEvent(new Event("change"));return file.size;})()`);
    const originalSrc=await evaluate(sid,"document.getElementById('sponsor-image').src");
    assert.equal(await setFileSize(5*1024*1024),5*1024*1024);
    await waitFor(()=>evaluate(sid,`document.getElementById('sponsor-image').src!==${JSON.stringify(originalSrc)} && document.getElementById('sponsor-image').complete && document.getElementById('sponsor-image').naturalWidth>0 && !document.getElementById('pay').disabled`),'5 MiB replacement',150);
    const validSrc=await evaluate(sid,"document.getElementById('sponsor-image').src");
    await setFileSize(5*1024*1024+1);
    await waitFor(()=>evaluate(sid,"document.getElementById('preview-status').textContent.includes('5 MB')"),'reject one byte over limit',150);
    assert.equal(await evaluate(sid,"document.getElementById('sponsor-image').src"),validSrc,'invalid replacement preserves valid draft');
    await evaluate(sid,`(()=>{document.getElementById("use-url").click();document.getElementById("image-url").value=${JSON.stringify(imageUrl)};document.getElementById("preview-url").click()})()`);
    try{await waitFor(()=>evaluate(sid,`document.getElementById('sponsor-image').src!==${JSON.stringify(validSrc)} && document.getElementById('sponsor-image').complete && document.getElementById('url-entry').hidden && !document.getElementById('pay').disabled`),'HTTPS image URL preview',100)}catch(e){console.error('preview state',await evaluate(sid,"({status:document.getElementById('preview-status').textContent,slot:document.getElementById('slot-status').textContent,hidden:document.getElementById('url-entry').hidden,pay:document.getElementById('pay').disabled,src:document.getElementById('sponsor-image').src})"),interceptionError);throw e}
    await evaluate(sid,"document.getElementById('close-reserve').click()");
    await waitFor(()=>evaluate(sid,"document.getElementById('reserve-panel').hidden && document.getElementById('sponsor-link').dataset.preview==='false'"),'cancel restores placement',100);
    console.log('AD CREATIVE PASS: replacement and oversize handling, URL preview, cancel, no checkout sent.');
    fixture=true;await cdp('Page.reload',{},sid);
    await waitFor(()=>evaluate(sid,"document.getElementById('sponsor-link')?.dataset.empty==='false' && document.getElementById('sponsor-image').complete && document.getElementById('sponsor-image').naturalWidth>0"),'approved image creative fixture',150);
    assert.equal(await evaluate(sid,"document.getElementById('sponsor-link').href"),destination);
    assert.equal(await evaluate(sid,"document.getElementById('sponsor-link').target"),'');
    assert.match(await evaluate(sid,"document.getElementById('sponsor-image').src"),/^blob:/);
    await save('idle-image-sponsor-fixture.png');
    // Even an occupied paid placement can be previewed, without navigating to
    // the sponsor or transmitting the chosen local file.
    await evaluate(sid,`(()=>{const file=new File([Uint8Array.from(atob(${JSON.stringify(png)}),c=>c.charCodeAt(0))],"another.png",{type:"image/png"});const dt=new DataTransfer();dt.items.add(file);const el=document.getElementById("image-file");el.files=dt.files;el.dispatchEvent(new Event("change"));})()`);
    await waitFor(()=>evaluate(sid,"document.getElementById('sponsor-link').dataset.preview==='true' && !document.getElementById('reserve-panel').hidden"),'preview over active sponsor',100);
    await evaluate(sid,"document.getElementById('close-reserve').click()");
    await waitFor(()=>evaluate(sid,`document.getElementById('reserve-panel').hidden && document.getElementById('sponsor-link').href===${JSON.stringify(destination)}`),'restore active sponsor',150);
    console.log('OCCUPIED PLACEMENT PASS: user can upload any time and cancel restores advertiser link.');
    await cdp('Emulation.clearDeviceMetricsOverride',{},sid);
    // Use an owned temporary idle tab. A lease never displays a sponsor.
    const lease=await request({op:'start'});const leasedSid=await attach(lease.target_id);
    assert.equal(await evaluate(leasedSid,"!!document.getElementById('sponsor-link')&&!document.getElementById('sponsor-link').hidden"),false);
    await request({op:'stop',session_id:lease.session_id});
    await cdp('Fetch.disable',{},sid);await cdp('Fetch.disable',{},workerSid);ws.removeEventListener('message',listener);
    if(interceptionError)throw interceptionError;assert.equal(checkoutCalls,0);
    console.log('IMAGE SPONSOR PASS: staging slot fixture, inline reservation, synthetic approved image in real Chrome, anonymous raster fetch, direct link, lease hidden.');
  }
