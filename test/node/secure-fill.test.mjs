import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {secureFillFromFile,securityInputDirectory} from '../../runtime/core/browser/secure-fill.mjs';

const PAGE='https://neo.example.test/authorize?response_type=code&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback';
const DIRNAME='neo-'+randomBytes(8).toString('hex')+'.json';
function fixture({overrides={},mode=0o600}={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-security-'));
  const dir=securityInputDirectory(root);
  fs.mkdirSync(dir,{mode:0o700});
  fs.chmodSync(dir,0o700);
  const file=path.join(dir,DIRNAME);
  const value={
    version:1,purpose:'oauth_authorization',origin:'https://neo.example.test',
    path:'/authorize',redirect_uri:'https://claude.ai/api/mcp/auth_callback',
    fields:{token:'synthetic-only-secret-not-a-real-token'},expires_at:new Date(Date.now()+120000).toISOString(),
    delete_after_use:true,...overrides
  };
  fs.writeFileSync(file,JSON.stringify(value),{mode});
  fs.chmodSync(file,mode);
  const cleanup=()=>fs.rmSync(root,{recursive:true,force:true});
  return {root,file,value,cleanup};
}
test('only Runtime sees secret; one-time file deleted and result redacted',async()=>{
  const f=fixture();
  try{
    let inserted='';
    const result=await secureFillFromFile({
      file:f.file,localRoot:f.root,pageURL:PAGE,sessionId:'test-session',
      focus:async(selector,url)=>selector==='input[name="token"][type="password"]'&&url===PAGE,
      insertText:async secret=>{inserted=secret}
    });
    assert.equal(inserted,f.value.fields.token);
    assert.deepEqual(result,{filled:true,consumed:true,purpose:'oauth_authorization'});
    assert.equal(JSON.stringify(result).includes(inserted),false);
    assert.equal(fs.existsSync(f.file),false);
    await assert.rejects(secureFillFromFile({file:f.file,localRoot:f.root,pageURL:PAGE,sessionId:'test-session',focus:async()=>true,insertText:async()=>{}}));
  }finally{f.cleanup()}
});
test('wrong issuer, callback or expired input never reaches browser or consumes the file',async()=>{
  for(const change of [
    {pageURL:PAGE.replace('neo.example.test','other.example.test')},
    {pageURL:PAGE.replace('claude.ai','evil.example')},
    {overrides:{expires_at:new Date(Date.now()-1000).toISOString()}},
    {overrides:{redirect_uri:'https://evil.example/redirect'}},
  ]){
    const f=fixture({overrides:change.overrides});
    try{
      let calls=0;
      await assert.rejects(secureFillFromFile({file:f.file,localRoot:f.root,pageURL:change.pageURL??PAGE,
        sessionId:'test-session',focus:async()=>{calls++;return true},insertText:async()=>{calls++}}));
      assert.equal(calls,0);
      assert.equal(fs.existsSync(f.file),true);
    }finally{f.cleanup()}
  }
});
test('world-change failure consumes and destroys the one-time input without exposing it',async()=>{
  const f=fixture();
  try{
    let calls=0;
    await assert.rejects(secureFillFromFile({file:f.file,localRoot:f.root,pageURL:PAGE,sessionId:'test-session',
      getCurrentURL:async()=>++calls===1?PAGE:'https://evil.example/',
      focus:async()=>true,insertText:async()=>assert.fail('must never inject')}));
    assert.equal(fs.existsSync(f.file),false);
  }finally{f.cleanup()}
});
test('unsafe permissions, symlinks and arbitrary paths rejected',async()=>{
  const f=fixture({mode:0o644});
  try{
    await assert.rejects(secureFillFromFile({file:f.file,localRoot:f.root,pageURL:PAGE,sessionId:'test-session',focus:async()=>true,insertText:async()=>{}}));
    fs.chmodSync(f.file,0o600);
    const link=path.join(path.dirname(f.file),'neo-'+randomBytes(8).toString('hex')+'.json');
    fs.symlinkSync(f.file,link);
    await assert.rejects(secureFillFromFile({file:link,localRoot:f.root,pageURL:PAGE,sessionId:'test-session',focus:async()=>true,insertText:async()=>{}}));
    fs.unlinkSync(link);
    await assert.rejects(secureFillFromFile({file:'/tmp/neo-secret',localRoot:f.root,pageURL:PAGE,sessionId:'test-session',focus:async()=>true,insertText:async()=>{}}));
  }finally{f.cleanup()}
});

test('secure_fill reconciles lost CDP acknowledgement after a real input without returning secret',async()=>{
  const f=fixture();
  try{
    let fieldFilled=false,confirmCount=0;
    const receipt=await secureFillFromFile({
      file:f.file,localRoot:f.root,pageURL:PAGE,sessionId:'test-session',
      focus:async()=>true,getCurrentURL:async()=>PAGE,
      insertText:async secret=>{
        assert.equal(secret,f.value.fields.token);
        fieldFilled=true;
        throw Error('synthetic CDP reply lost');
      },
      confirmFilled:async url=>{
        assert.equal(url,PAGE);confirmCount++;
        return fieldFilled;
      },
    });
    assert.deepEqual(receipt,{filled:true,consumed:true,purpose:'oauth_authorization'});
    assert.equal(confirmCount,1);
    assert.equal(fs.existsSync(f.file),false);
  }finally{f.cleanup()}
});
test('secure_fill never assumes injection succeeded when the read-only confirmation fails',async()=>{
  const f=fixture();
  try{
    await assert.rejects(secureFillFromFile({
      file:f.file,localRoot:f.root,pageURL:PAGE,sessionId:'test-session',
      focus:async()=>true,getCurrentURL:async()=>PAGE,
      insertText:async()=>{throw Error('CDP did not deliver input');},
      confirmFilled:async()=>false,
    }),/Security input invalid/);
    assert.equal(fs.existsSync(f.file),false);
  }finally{f.cleanup()}
});

test('ChatGPT exact callback is accepted but callback hostname and path lookalikes are rejected',async()=>{
 const callback='https://chatgpt.com/connector_platform_oauth_redirect';
 const page='https://neo.example.test/authorize?redirect_uri='+encodeURIComponent(callback);
 const f=fixture({overrides:{redirect_uri:callback}});
 try{
  let inserted=0;
  const args={file:f.file,localRoot:f.root,pageURL:page,sessionId:'test-session',
   focus:async()=>true,insertText:async()=>{inserted++}};
  const refused=page.replace(encodeURIComponent(callback),encodeURIComponent(callback+'/not-allowed'));
  await assert.rejects(secureFillFromFile({...args,pageURL:refused}));
  assert.equal(inserted,0);
  const result=await secureFillFromFile(args);
  assert.equal(result.consumed,true);
  assert.equal(inserted,1);
  assert.equal(fs.existsSync(f.file),false);
 }finally{f.cleanup()}
});

test('Gemini exact dynamic OAuth relay is permitted; lookalikes are blocked',async()=>{
 const callback='https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-d34d03a6c281870b96979948';
 const page='https://neo.example.test/authorize?redirect_uri='+encodeURIComponent(callback);
 const f=fixture({overrides:{redirect_uri:callback}});
 try{
   let writes=0;
   const args={file:f.file,localRoot:f.root,pageURL:page,sessionId:'test-session',
     focus:async()=>true,insertText:async()=>{writes++}};
   for(const bad of [
     callback.replace('googleusercontent.com','googleusercontent.com.evil.test'),
     callback.replace('/r/','/unknown/'),
     callback+'?evil=1',callback.replace('d34d','D34D'),
     'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-anything',
   ]){
     const other=fixture({overrides:{redirect_uri:bad}});
     try{await assert.rejects(secureFillFromFile({...args,file:other.file,
       pageURL:'https://neo.example.test/authorize?redirect_uri='+encodeURIComponent(bad)}));}
     finally{other.cleanup()}
   }
   assert.equal(writes,0);
   const result=await secureFillFromFile(args);
   assert.equal(result.filled,true);assert.equal(writes,1);
 }finally{f.cleanup()}
});

// V2 page_secret: any HTTPS page, exact origin + path + field selector.
const PAGE2='https://shop.example.test/account/signup?step=2';
const v2=(o={})=>({version:2,purpose:'page_secret',origin:'https://shop.example.test',path:'/account/signup',
  selector:'#password',value:'synthetic-page-secret',expires_at:new Date(Date.now()+120000).toISOString(),delete_after_use:true,...o});
function fixture2(value){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-security-'));
  const dir=securityInputDirectory(root);
  fs.mkdirSync(dir,{mode:0o700});fs.chmodSync(dir,0o700);
  const file=path.join(dir,'neo-'+randomBytes(8).toString('hex')+'.json');
  fs.writeFileSync(file,JSON.stringify(value),{mode:0o600});fs.chmodSync(file,0o600);
  return {root,file,cleanup:()=>fs.rmSync(root,{recursive:true,force:true})};
}
test('page_secret fills the named field on its exact page and returns only flags',async()=>{
  const f=fixture2(v2());
  try{
    let inserted='',focused=null,confirmedWith=null;
    const result=await secureFillFromFile({file:f.file,localRoot:f.root,pageURL:PAGE2,sessionId:'s1',
      focus:async(selector,url)=>{focused=[selector,url];return true},insertText:async s=>{inserted=s}});
    assert.deepEqual(focused,['#password',PAGE2]);
    assert.equal(inserted,'synthetic-page-secret');
    assert.deepEqual(result,{filled:true,consumed:true,purpose:'page_secret'});
    assert.equal(fs.existsSync(f.file),false);
    const g=fixture2(v2());
    try{
      await secureFillFromFile({file:g.file,localRoot:g.root,pageURL:PAGE2,sessionId:'s1',focus:async()=>true,
        insertText:async()=>{throw Error('lost ack')},confirmFilled:async(url,selector)=>{confirmedWith=[url,selector];return true}});
      assert.deepEqual(confirmedWith,[PAGE2,'#password']);
    }finally{g.cleanup()}
  }finally{f.cleanup()}
});
test('page_secret is rejected before claim for wrong page, shape, expiry or Session',async()=>{
  for(const [over,page,session] of [
    [{},PAGE2.replace('https:','http:'),'s1'],
    [{},PAGE2.replace('shop.example.test','evil.example.test'),'s1'],
    [{},'https://shop.example.test/account/login','s1'],
    [{extra:1},PAGE2,'s1'],
    [{value:''},PAGE2,'s1'],
    [{selector:' '},PAGE2,'s1'],
    [{expires_at:new Date(Date.now()-1).toISOString()},PAGE2,'s1'],
    [{expires_at:new Date(Date.now()+11*60000).toISOString()},PAGE2,'s1'],
    [{session_id:'other'},PAGE2,'s1'],
    [{delete_after_use:false},PAGE2,'s1'],
    [{version:1},PAGE2,'s1'],
  ]){
    const f=fixture2(v2(over));
    try{
      let calls=0;
      await assert.rejects(secureFillFromFile({file:f.file,localRoot:f.root,pageURL:page,sessionId:session,
        focus:async()=>{calls++;return true},insertText:async()=>{calls++}}));
      assert.equal(calls,0,JSON.stringify(over)+' '+page);
      assert.equal(fs.existsSync(f.file),true);
    }finally{f.cleanup()}
  }
});
test('page_secret with a session_id binds to that Session',async()=>{
  const f=fixture2(v2({session_id:'s1'}));
  try{
    const r=await secureFillFromFile({file:f.file,localRoot:f.root,pageURL:PAGE2,sessionId:'s1',focus:async()=>true,insertText:async()=>{}});
    assert.equal(r.purpose,'page_secret');
  }finally{f.cleanup()}
});
