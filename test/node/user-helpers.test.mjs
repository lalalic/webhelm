import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {validateExtensionCommand,diagnosticEvent,loadUserHelpers} from '../../runtime/user-helpers.mjs';

test('Runtime policy rejects lifecycle, global and unrecognized commands',()=>{
  for(const method of ['Target.createTarget','Target.getTargets','Target.closeTarget',
    'Browser.close','Browser.setDownloadBehavior','Page.bringToFront','Page.navigate',
    'Runtime.evaluate','Network.getResponseBody','Storage.getCookies','Future.method']){
    assert.throws(()=>validateExtensionCommand(method,{}),/prohibited/);
  }
  assert.equal(validateExtensionCommand('Page.getLayoutMetrics',{}),'Page.getLayoutMetrics');
  for(const key of ['targetId','sessionId','browserContextId','executionContextId','frameId']){
    assert.throws(()=>validateExtensionCommand('DOM.getDocument',{[key]:'elsewhere'}),/prohibited/);
  }
});
test('diagnostics omit request content and preserve response status',()=>{
  const p=diagnosticEvent('Network.responseReceived',{requestId:'sample',response:{status:200,mimeType:'video/mp4',headers:{sample:'redacted'},url:'https://example.test/private'}});
  assert.equal(p.status,200);assert.equal(p.mimeType,'video/mp4');
  assert.equal('headers' in p,false);assert.equal('url' in p,false);
  assert.equal(diagnosticEvent('Network.webSocketFrameReceived',{}),null);
});
test('local user helpers are separately discovered and cannot shadow builtins',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wh-helpers-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  assert.deepEqual(Object.keys(await loadUserHelpers(dir,{},()=>{})),[]);
  fs.writeFileSync(path.join(dir,'metrics.mjs'),"export default {name:'metrics',execute:async (sdk)=>sdk.cdp('Page.getLayoutMetrics')}");
  const h=await loadUserHelpers(dir,{},(run,args)=>run({cdp:async method=>{validateExtensionCommand(method);return {ok:true};}},...args));
  assert.deepEqual(await h.metrics(),{ok:true});
  await assert.rejects(loadUserHelpers(dir,{metrics:()=>{}},()=>{}),/conflicting/);
});
