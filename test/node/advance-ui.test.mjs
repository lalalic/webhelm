import test from 'node:test';
import assert from 'node:assert/strict';
import {usageSeries,localActivityTime,usageRatio} from '../../runtime/extension/usage.mjs';
import {httpsUrl,loadAdImage,encodeAdUpload,MAX_UPLOAD,campaignQuote} from '../../runtime/extension/ad-creative.mjs';
test('30-day chart uses local dates, zero-filled missing days and real aggregates',()=>{
 const series=usageSeries([{day:'2026-11-05',credits:12,runs:2},{day:'2026-12-04',credits:5,runs:3},{day:'2026-11-04',credits:99,runs:1}],new Date(2026,11,4,23,59,0));
 assert.equal(series.length,30);assert.equal(series[0].day,'2026-11-05');assert.equal(series.at(-1).day,'2026-12-04');assert.equal(series[1].credits,0);assert.equal(series.reduce((n,r)=>n+r.credits,0),17);
});
test('approved image fetch is anonymous, bounded and raster-only',async()=>{
 for(const url of ['http://example.test/a','https://u:p@example.test/a','javascript:alert(1)','https://example.test:1234/a'])assert.throws(()=>httpsUrl(url));
 const fetcher=async(url,options)=>{assert.equal(url,'https://example.test/ad.png');assert.equal(options.credentials,'omit');assert.equal(options.redirect,'error');assert.equal(options.referrerPolicy,'no-referrer');return new Response(new Uint8Array([137,80,78,71]),{headers:{'content-type':'image/png'}})};
 const image=await loadAdImage('https://example.test/ad.png',{fetcher});assert.equal(image.type,'image/png');assert.equal(image.size,4);
 for(const type of ['text/html','image/svg+xml'])await assert.rejects(loadAdImage('https://example.test/ad.png',{fetcher:async()=>new Response('bad',{headers:{'content-type':type}})}),/Invalid advertisement/);
 await assert.rejects(loadAdImage('https://example.test/ad.png',{fetcher:async()=>new Response('bad',{headers:{'content-type':'image/png','content-length':'9999999'}})}),/Invalid advertisement/);
});

test('advertiser upload is bounded and serializes only MIME and bytes',async()=>{
 const png=new Blob([new Uint8Array([137,80,78,71])],{type:'image/png'});
 assert.deepEqual(await encodeAdUpload(png),{mime:'image/png',data:'iVBORw=='});
 assert.equal(MAX_UPLOAD,5*1024*1024);
 const bytes=new Uint8Array(MAX_UPLOAD);bytes[0]=137;bytes[bytes.length-1]=255;
 const large=await encodeAdUpload(new Blob([bytes],{type:'image/png'}));
 assert.deepEqual(Buffer.from(large.data,'base64'),Buffer.from(bytes));
 for(const file of [null,new Blob([], {type:'image/png'}),new Blob(['<svg/>'],{type:'image/svg+xml'}),new Blob([new Uint8Array(MAX_UPLOAD+1)],{type:'image/jpeg'})])await assert.rejects(encodeAdUpload(file),/up to 5 MB/);
});

import {PLATFORM_LOGOS,platformLogo,platformInstallState} from '../../runtime/extension/platform-install-state.mjs';
test('Official card status distinguishes local coverage from removable downloaded packs',()=>{
 const pack={registry:'Official',installedVersion:'a'.repeat(40),enabledPlatforms:['other'],platformCatalog:{youtube:{actions:[{name:'inspect'},{name:'post'}]}}};
 const action=(name,source='Local',blocked=false,platform='youtube')=>({platform,name,source,blocked});
 assert.equal(platformInstallState(pack,'youtube',[action('inspect'),action('post')]),'local');
 assert.equal(platformInstallState(pack,'youtube',[action('inspect','Override'),action('post')]),'local');
 assert.equal(platformInstallState(pack,'youtube',[action('inspect')]),'partial');
 assert.equal(platformInstallState(pack,'youtube',[action('inspect'),action('post','Local',true)]),'partial');
 assert.equal(platformInstallState(pack,'youtube',[action('inspect','Public'),action('post','Local',true),action('post','Local',false,'other')]),'available');
 assert.equal(platformInstallState({...pack,enabledPlatforms:['youtube']},'youtube',[action('inspect'),action('post')]),'downloaded');
 assert.equal(platformInstallState({...pack,platformCatalog:{}},'youtube',[action('inspect')]),'local-unknown');
 assert.equal(platformInstallState({registry:'Public'},'youtube',[action('inspect'),action('post')]),'available');
 assert.equal(platformInstallState({registry:'Public',installedVersion:'1.0.0'},'youtube',[]),'downloaded');
});

test('Official logos are bundled raster assets; unknown platforms do not use a placeholder or remote image',()=>{
 assert.equal(PLATFORM_LOGOS.length,17);
 assert.equal(new Set(PLATFORM_LOGOS).size,17);
 assert.equal(platformLogo('youtube'),'icons/platform-logos/youtube.png');
 for(const slug of ['unknown','../../secret','https://example.test/logo.png'])assert.equal(platformLogo(slug),null);
});

test('campaign quote multiplies days and installations using integer cents and UTC dates',()=>{
 const price={today:'2026-12-30',unitCents:2,minBudgetCents:500,maxBudgetCents:100000};
 assert.deepEqual(campaignQuote(5,100,price),{startDay:'2026-12-30',endDay:'2027-01-03',budgetCents:1000,dailyCents:200,valid:true});
 assert.deepEqual(campaignQuote(3,200,price,'2027-01-04'),{startDay:'2027-01-04',endDay:'2027-01-06',budgetCents:1200,dailyCents:400,valid:true});
 for(const date of ['2026-12-29','2027-02-30','2027-04-01',''])assert.throws(()=>campaignQuote(5,100,price,date),/start date/);
 assert.equal(campaignQuote(1,249,price).valid,false);
 assert.equal(campaignQuote(1,250,price).valid,true);
 assert.equal(campaignQuote(1,50000,price).valid,true);
 assert.equal(campaignQuote(1,50001,price).valid,false);
 for(const args of [[0,100],[91,100],[1,0],[1,1.5],[Infinity,100],[90,Number.MAX_SAFE_INTEGER]])assert.throws(()=>campaignQuote(...args,price));
});

test('local date and time rendering retains zero and respects midnight/DST',()=>{
 const prior=process.env.TZ;process.env.TZ='America/Toronto';
 try{
  const series=usageSeries([],new Date('2026-11-02T01:30:00Z'));
  assert.equal(series.at(-1).day,'2026-11-01');
  assert.equal(new Set(series.map(x=>x.day)).size,30);
  assert.equal(localActivityTime('2026-11-02 01:30:00'),new Date('2026-11-02T01:30:00Z').toLocaleString());
  assert.equal(usageRatio({todayCalls:0,totalCalls:0}),'0 / 0');
 }finally{if(prior===undefined)delete process.env.TZ;else process.env.TZ=prior}
});

 test("only official house URL permits SVG",async()=>{const fetcher=async()=>new Response("<svg/>",{headers:{"content-type":"image/svg+xml"}});const url="https://webhelm-commerce-production.lalalic-48f.workers.dev/api/v2/house-image?locale=zh";assert.equal((await loadAdImage(url,{fetcher,officialHouse:true})).type,"image/svg+xml");await assert.rejects(loadAdImage(url,{fetcher}));await assert.rejects(loadAdImage("https://example.test/ad.svg",{fetcher,officialHouse:true}));});
