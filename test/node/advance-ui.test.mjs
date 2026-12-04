import test from 'node:test';
import assert from 'node:assert/strict';
import {usageSeries} from '../../runtime/extension/usage.mjs';
import {httpsUrl,loadAdImage,encodeAdUpload,MAX_UPLOAD} from '../../runtime/extension/ad-creative.mjs';
test('30-day chart uses UTC dates, zero-filled missing days and real aggregates',()=>{
 const series=usageSeries([{day:'2026-11-05',credits:12,runs:2},{day:'2026-12-04',credits:5,runs:3},{day:'2026-11-04',credits:99,runs:1}],new Date('2026-12-04T23:59:00Z'));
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
 for(const file of [null,new Blob([], {type:'image/png'}),new Blob(['<svg/>'],{type:'image/svg+xml'}),new Blob([new Uint8Array(MAX_UPLOAD+1)],{type:'image/jpeg'})])await assert.rejects(encodeAdUpload(file),/up to 500 KB/);
});
