import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {startOffscreenScreenshotPolling} from '../../runtime/core/demo/offscreen-screenshot-polling.mjs';
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('offscreen CDP poller emits genuinely fresh pixels and stops without touching foreground focus',async()=>{
  let pagePixels=0;
  const seen=[];
  const poll=startOffscreenScreenshotPolling({
    intervalMs:12,
    capture:async()=>({data:'real-jpeg-source-'+pagePixels}),
    onFrame:frame=>seen.push(frame.data),
    onError:e=>{throw e},
  });
  await wait(45);
  pagePixels=1;
  await wait(45);
  assert.ok(seen.includes('real-jpeg-source-0'));
  assert.ok(seen.includes('real-jpeg-source-1'));
  assert.ok(poll.stats.frames>=4,poll.stats);
  assert.equal(poll.stats.focus_changed,false);
  poll.stop();
  const prior=seen.length;
  await wait(35);
  assert.equal(seen.length,prior,'No late screenshot after stop');
  assert.equal(poll.stats.active,false);
});

test('three consecutive screenshot failures fail closed, never silently encode stale frame',async()=>{
  const errors=[];
  const poll=startOffscreenScreenshotPolling({
    intervalMs:10,
    capture:async()=>{throw Error('CDP detached')},
    onFrame:()=>assert.fail('Unexpected fake frame'),
    onError:e=>errors.push(e.message),
  });
  await wait(110);
  assert.equal(errors.length,1);
  assert.match(errors[0],/repeatedly failed.*CDP detached/);
  assert.equal(poll.stats.active,false);
  assert.equal(poll.stats.consecutive_errors,3);
  assert.equal(poll.stats.frames,0);
});

test('poller ignores in-flight late screenshot after owner stops, preserving Session privacy',async()=>{
  let resolveFrame;
  const gate=new Promise(resolve=>{resolveFrame=resolve});
  const frames=[];
  const poll=startOffscreenScreenshotPolling({
    intervalMs:10,
    capture:()=>gate,
    onFrame:frame=>frames.push(frame),
  });
  await wait(15);
  poll.stop();
  resolveFrame({data:'late-offscreen-frame'});
  await wait(28);
  assert.equal(frames.length,0);
});

test('native offscreen Demo does not activate, foreground or screencast a Session tab',async()=>{
  const source=await readFile(new URL('../../runtime/core/demo/session-demo.mjs',import.meta.url),'utf8');
  assert.match(source,/Page\.captureScreenshot/);
  assert.match(source,/startOffscreenScreenshotPolling/);
  assert.doesNotMatch(source,/browser\.send\('Page\.bringToFront'/);
  assert.doesNotMatch(source,/browser\.send\('Target\.activateTarget'/);
  assert.doesNotMatch(source,/browser\.send\('Page\.startScreencast'/);
  assert.match(source,/scale=Math\.min\(1,1280\/\(viewport\.width\*dpr\),720\/\(viewport\.height\*dpr\)\)/);
});
