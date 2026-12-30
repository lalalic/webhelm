import test from 'node:test';
import assert from 'node:assert/strict';
import {vaultSecureFill,assertVaultUnlocked,focusExpression} from '../../runtime/core/browser/vault-fill.mjs';
import {ControlChannel} from '../../runtime/extension/control-channel.mjs';

const DUMMY='dummy-test-value-1234';
const ENTRY={name:'example-login',sites:['https://example.com'],subdomains:false,kind:'secret',value:DUMMY};
function fakeSession({url='https://example.com/login',focus='ok',loader='L1',insertFails=false,entry=ENTRY}={}){
  const s={targetId:'T1',targets:new Set(['T1']),session_id:'sess1'};
  const calls=[];
  const state={loader};
  const evaluate=async(_s,expr)=>{
    calls.push(['eval',expr.slice(0,40)]);
    if(expr==='location.href')return url;
    if(expr.includes('data-webhelm-secure-input')&&expr.includes('setAttribute'))return focus;
    return false;
  };
  const cdp=async(_s,method,params)=>{
    calls.push([method,params]);
    if(method==='Page.getFrameTree')return {frameTree:{frame:{loaderId:state.loader}}};
    if(method==='Input.insertText'&&insertFails)throw Error('transport lost');
    return {};
  };
  const openVaultFn=()=>({entry:name=>name===entry?.name?entry:null});
  return {s,calls,state,deps:{evaluate,cdp,layout:{},openVaultFn}};
}

test('secure_fill from the Vault types the value on its own site and returns status only',async()=>{
  const {s,calls,deps}=fakeSession();
  const r=await vaultSecureFill(s,deps,{vault:'example-login',selector:'#password'});
  assert.deepEqual(r,{filled:true,vault:'example-login',kind:'secret'});
  assert.equal(JSON.stringify(r).includes(DUMMY),false);
  const typed=calls.filter(([m])=>m==='Input.insertText');
  assert.equal(typed.length,1);
  assert.equal(typed[0][1].text,DUMMY);
  assert.equal(s.demoOperationSuppressed,false);
});

test('secure_fill refuses another site, a missing entry and a bad field, without typing',async()=>{
  for(const [opts,input,message] of [
    [{url:'https://evil.test/login'},{vault:'example-login',selector:'#p'},/is for https:\/\/example.com, not this page/],
    [{url:'https://login.example.com/'},{vault:'example-login',selector:'#p'},/not this page/],
    [{},{vault:'missing',selector:'#p'},/No Vault entry named missing/],
    [{focus:'count'},{vault:'example-login',selector:'#p'},/exactly one visible field/],
    [{focus:'field'},{vault:'example-login',selector:'#p'},/password or one-time-code/],
    [{focus:'filled'},{vault:'example-login',selector:'#p'},/already has a value/],
    [{},{vault:'Bad Name',selector:'#p'},/entry name/],
    [{},{vault:'example-login'},/CSS selector/],
  ]){
    const {s,calls,deps}=fakeSession(opts);
    await assert.rejects(vaultSecureFill(s,deps,input),message);
    assert.equal(calls.some(([m])=>m==='Input.insertText'),false);
    assert.equal(s.vaultFilled?.size??0,0);
  }
});

test('after a Vault fill, js is locked in the Session until the page navigates or its tab closes',async()=>{
  const {s,state,deps}=fakeSession();
  await vaultSecureFill(s,deps,{vault:'example-login',selector:'#password'});
  await assert.rejects(assertVaultUnlocked(s,deps.cdp,'T1'),/js, js_in_frame and custom Helper CDP are off until/);
  s.targets.add('T2');
  await assert.rejects(assertVaultUnlocked(s,deps.cdp,'T2'),/off until that page navigates/,'another tab of the Session is locked too');
  state.loader='L2';
  await assertVaultUnlocked(s,deps.cdp,'T1');
  assert.equal(s.vaultFilled.has('T1'),false);
});

test('an unacknowledged insert is never retried and keeps the tab locked',async()=>{
  const {s,calls,deps}=fakeSession({insertFails:true});
  await assert.rejects(vaultSecureFill(s,deps,{vault:'example-login',selector:'#password'}),/could not be typed/);
  assert.equal(calls.filter(([m])=>m==='Input.insertText').length,1);
  assert.equal(s.vaultFilled.get('T1'),'L1');
});

test('the field check accepts text inputs only for text entries and masks them',()=>{
  const secret=focusExpression('https://example.com/','#f','secret');
  const text=focusExpression('https://example.com/','#f','text');
  assert.match(secret,/"secret"==='text'/);
  assert.match(text,/"text"==='text'/);
  assert.match(text,/-webkit-text-security/);
  assert.match(text,/data-webhelm-secure-input/);
});

function channel(){
  let now=100000,id=0;const storage={};
  const chrome={storage:{session:{async get(k){return {[k]:structuredClone(storage[k])}},async set(r){Object.assign(storage,structuredClone(r))}}}};
  return {c:new ControlChannel(chrome,()=>now,()=>'req-'+(++id)),storage,advance:ms=>{now+=ms}};
}
const sealed={v:1,key:'QUJD',iv:'QUJD',data:'QUJDRA=='};

test('Vault mailbox: validated requests, sealed values hidden from status, daemon key kept',async()=>{
  const {c,storage}=channel();
  await assert.rejects(c.requestVault('vault-list'),/not responding/);
  await c.poll([],[],'default','UFVCTElD');
  assert.equal((await c.status()).vaultKey,'UFVCTElD');
  await c.heartbeat([],[],'default');
  assert.equal((await c.status()).vaultKey,'UFVCTElD','a heartbeat keeps the daemon key');
  for(const [action,vault] of [
    ['vault-export',undefined],
    ['vault-save',{name:'Bad Name',sites:['https://example.com'],subdomains:false,kind:'secret'}],
    ['vault-save',{name:'a',sites:['https://example.com'],subdomains:false,kind:'secret',value:'plain'}],
    ['vault-save',{name:'a',sites:['https://example.com'],subdomains:false,kind:'secret',sealed:{...sealed,extra:1}}],
    ['vault-delete',{name:'a',sites:[]}],
    ['vault-save',{name:'a',site:'https://example.com',subdomains:false,kind:'secret'}],
    ['vault-save',{name:'a',sites:'https://example.com',subdomains:false,kind:'secret'}],
    ['vault-list',{name:'a'}],
  ])await assert.rejects(c.requestVault(action,vault),/Invalid Vault request/);
  const vault={name:'example-login',sites:['https://example.com'],subdomains:false,kind:'secret',sealed};
  await c.requestVault('vault-save',vault);
  assert.equal(JSON.stringify((await c.status()).request).includes('QUJDRA=='),false);
  const polled=await c.poll([],[],'default','UFVCTElD');
  assert.deepEqual(polled,{id:'req-1',action:'vault-save',vault});
  await c.complete('req-1',{ok:true,data:{profile:'default',entries:[{name:'example-login'}],saved:'example-login'}});
  assert.deepEqual((await c.status()).lastResult.data.saved,'example-login');
  assert.equal(JSON.stringify(storage).includes('QUJDRA=='),false,'the sealed value leaves the mailbox once done');
});

test('closing the filled tab ends the lock',async()=>{
  const {s,deps}=fakeSession();
  await vaultSecureFill(s,deps,{vault:'example-login',selector:'#password'});
  s.targets.delete('T1');
  await assertVaultUnlocked(s,deps.cdp,'T2');
  assert.equal(s.vaultFilled.size,0);
});
