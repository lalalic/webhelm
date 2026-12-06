import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {generateKeyPairSync,sign,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {LocalCredits,INITIAL_CREDITS,TOPUP_CENTS,actionSucceeded} from '../../runtime/local-credits.mjs';
import {actionDefinition} from '../../runtime/platforms.mjs';
test('legacy and new action pricing, defaults zero, invalid prices rejected',()=>{
 const manifest={platform:'fixture',actions:{free:'actions/a.mjs',default:{path:'actions/b.mjs'},paid:{path:'actions/c.mjs',credits:3},zero:{path:'actions/d.mjs',credits:0},bad:{path:'actions/e.mjs',credits:-1},float:{path:'actions/f.mjs',credits:1.2}}};
 assert.equal(actionDefinition(manifest,'free').credits,0);
 assert.equal(actionDefinition(manifest,'default').credits,0);
 assert.equal(actionDefinition(manifest,'zero').credits,0);
 assert.equal(actionDefinition(manifest,'paid').credits,3);
 assert.throws(()=>actionDefinition(manifest,'bad'),/invalid credits/);
 assert.throws(()=>actionDefinition(manifest,'float'),/invalid credits/);
});
test('offline local SQLite receipt and per-action counter: duplicate, failed, restart, insufficient',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'webhelm-local-credit-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'credits.sqlite3');
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 const opts={publicKey:publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('base64')};
 let store=new LocalCredits(file,opts);
 const orig={id:randomUUID(),walletId:store.status().id,credits:500,mode:'test'};
 const signed={...orig,signature:sign(null,Buffer.from(JSON.stringify(orig)),privateKey).toString('hex')};
 assert.equal(store.status().balance,1000);
 store.db.prepare('UPDATE wallet SET balance=0').run();
 assert.throws(()=>store.reserve('fixture','paid',3),/Insufficient/);
 const free=store.reserve('fixture','free',0);
 assert.deepEqual(store.settle(free,true),{charged:0,balance:0});
 assert.throws(()=>store.importReceipt({...signed,credits:1000}),/signature/);
 assert.deepEqual(store.importReceipt(signed),{credited:500,balance:500});
 assert.deepEqual(store.importReceipt(signed),{credited:0,balance:500});
 const a=store.reserve('fixture','three',3), b=store.reserve('fixture','seven',7);
 assert.equal(store.status().balance,500);
 assert.throws(()=>store.reserve("fixture","oversubscribe",491),/Insufficient/);
 assert.deepEqual(store.settle(a,true),{charged:3,balance:497});
 assert.deepEqual(store.settle(a,true),{charged:3,balance:497});
 assert.deepEqual(store.settle(b,false),{charged:0,balance:497});
 assert.deepEqual(store.settle(b,false),{charged:0,balance:497});
 assert.throws(()=>store.settle(b,true),/conflict/);
 store.close();store=new LocalCredits(file,opts);
 assert.equal(store.status().balance,497);
 assert.equal(store.status().history.length,3);
 assert.equal(store.status().usage.reduce((n,x)=>n+x.credits,0),3);
 assert.equal(store.status().usage.reduce((n,x)=>n+x.runs,0),2);
 assert.equal(store.status().history.find(x=>x.id===b).state,'released');
 assert.throws(()=>store.reserve('fixture','too-expensive',498),/Insufficient/);
 assert.equal(store.status().balance,497);
 assert.equal(fs.statSync(file).mode&0o777,0o600);
 store.close();
});

test('usage aggregation includes more than the limited history and excludes failed/reserved runs',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-usage-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const store=new LocalCredits(path.join(root,'credits.sqlite3'));t.after(()=>store.close());
 store.db.prepare('UPDATE wallet SET balance=500').run();
 for(let i=0;i<105;i++){const id=store.reserve('fixture','paid',1);store.settle(id,true)}
 store.settle(store.reserve('fixture','failure',9),false);store.reserve('fixture','pending',8);
 const data=store.status();
 assert.equal(data.history.length,100);assert.equal(data.usage.reduce((n,x)=>n+x.credits,0),105);assert.equal(data.usage.reduce((n,x)=>n+x.runs,0),105);
});

test('paid Actions need affirmative evidence; negative and ambiguous outcomes do not charge',()=>{
 for(const value of [false,null,undefined,{}, {status:'failed'}, {status:'login_required'}, {ok:false,success:true}, {ok:true,success:false}])assert.equal(actionSucceeded(value,null,3),false);
 for(const value of [true,{ok:true},{success:true}])assert.equal(actionSucceeded(value,null,3),true);
 assert.equal(actionSucceeded({status:'submitted'},v=>v.status==='submitted',3),true);
 assert.equal(actionSucceeded({ok:false},()=>true,3),false);
 assert.equal(actionSucceeded({ok:true},()=>false,3),false);
 assert.equal(actionSucceeded({title:'read'},null,0),true);
});
test('unsettled in-memory holds vanish on restart without changing balance or ledger',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-credit-holds-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'credits.sqlite3');
 let store=new LocalCredits(file);store.db.prepare('UPDATE wallet SET balance=10').run();
 const id=store.reserve('fixture','pending',8);
 assert.equal(store.status().balance,10);assert.equal(store.status().history.length,0);
 assert.throws(()=>store.reserve('fixture','other',3),/Insufficient/);
 store.close();store=new LocalCredits(file);
 assert.equal(store.status().balance,10);assert.equal(store.status().history.length,0);
 assert.throws(()=>store.settle(id,true),/Unknown local reservation/);
 const full=store.reserve('fixture','confirmed',10);assert.equal(store.settle(full,true).balance,0);
 store.close();
});

test('shared wallet prevents oversubscription by independent Profile workers',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-credit-shared-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'credits.sqlite3');
 const a=new LocalCredits(file),b=new LocalCredits(file);
 try{
  a.db.prepare('UPDATE wallet SET balance=10').run();
  assert.equal(a.status().id,b.status().id);
  const first=a.reserve('fixture','one',7);
  assert.throws(()=>b.reserve('fixture','two',4),/Insufficient/);
  assert.throws(()=>b.settle(first,true),/Unknown local reservation/);
  const second=b.reserve('fixture','three',3);
  assert.equal(b.settle(second,true).balance,7);
  assert.equal(a.settle(first,true).balance,0);
  assert.equal(b.status().balance,0);
 }finally{a.close();b.close()}
});

test('shared wallet has Profile-specific history and usage',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-profile-credits-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'credits.sqlite3'),a=new LocalCredits(file,{profile:'default'}),b=new LocalCredits(file,{profile:'work'});
 try{
  a.db.prepare('UPDATE wallet SET balance=10').run();
  a.settle(a.reserve('test','a',2),true);
  b.settle(b.reserve('test','b',3),true);
  assert.equal(a.status().balance,5);assert.equal(b.status().balance,5);
  assert.deepEqual(a.status().history.map(r=>r.action),['a']);
  assert.deepEqual(b.status().history.map(r=>r.action),['b']);
  assert.equal(a.status().usage.reduce((n,r)=>n+r.credits,0),2);
  assert.equal(b.status().usage.reduce((n,r)=>n+r.credits,0),3);
 }finally{a.close();b.close()}
});


test('welcome grant is exactly once per installation, including legacy wallets and multiple Profiles',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-welcome-credit-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'credits.sqlite3');
 const legacy=new DatabaseSync(file);
 legacy.exec('CREATE TABLE wallet(id TEXT PRIMARY KEY,balance INTEGER NOT NULL CHECK(balance>=0))');
 const wallet=randomUUID();legacy.prepare('INSERT INTO wallet VALUES(?,?)').run(wallet,237);legacy.close();
 let a=new LocalCredits(file,{profile:'default'});const b=new LocalCredits(file,{profile:'work'});
 assert.equal(INITIAL_CREDITS,1000);assert.equal(a.status().balance,1237);assert.equal(b.status().balance,1237);assert.equal(a.status().id,wallet);
 a.settle(a.reserve('fixture','action',10),true);a.close();b.close();
 a=new LocalCredits(file);assert.equal(a.status().balance,1227);assert.equal(a.db.prepare('SELECT count(*) AS n FROM wallet_grants').get().n,1);a.close();
});
test('one-dollar topup is blocked when the trusted production endpoint disables billing',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-topup-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const store=new LocalCredits(path.join(root,'credits.sqlite3'));t.after(()=>store.close());
 assert.ok(TOPUP_CENTS.includes(100));
 const fetchBefore=globalThis.fetch;
 globalThis.fetch=async()=>Response.json({environment:'production',paymentMode:'live',billingEnabled:false});
 try{await assert.rejects(store.topup(100),/Payments are not available/)}finally{globalThis.fetch=fetchBefore}

 assert.equal(store.status().pending.length,0);assert.equal(store.status().balance,1000);
});

test('legacy pending test-mode Checkout stays claimable after production cutover',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-legacy-checkout-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'credits.sqlite3');
 const before=new LocalCredits(file);
 const id=randomUUID();
 before.db.prepare('INSERT INTO pending_topups(id,cents) VALUES(?,500)').run(id);
 before.db.exec('ALTER TABLE pending_topups RENAME TO pending_old');
 before.db.exec("CREATE TABLE pending_topups(id TEXT PRIMARY KEY,cents INTEGER NOT NULL,state TEXT NOT NULL DEFAULT 'pending')");
 before.db.exec('INSERT INTO pending_topups(id,cents,state) SELECT id,cents,state FROM pending_old');
 before.db.exec('DROP TABLE pending_old');
 before.close();
 const after=new LocalCredits(file);
 try{
  assert.deepEqual(after.status().pending.map(x=>({...x})),[{id,cents:500,mode:'test'}]);
  assert.equal(after.status().balance,1000);
 }finally{after.close()}
});
