import {DatabaseSync} from 'node:sqlite';
import {createPublicKey,verify,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {CONFIG_ROOT} from './config-paths.mjs';
export const CREDIT_DB=path.join(CONFIG_ROOT,'credits.sqlite3');
const ID=/^[a-f0-9-]{36}$/;
export const COMMERCE_BASE='https://webhelm-commerce-v2-staging.lalalic-48f.workers.dev';
export const RECEIPT_PUBLIC_KEY='482IXrszLTcmgiBkLyt6bB4x68scL3dYZ7P1tFyQ4k4=';
// Paid Actions must positively attest success. Queue-specific predicates are
// authoritative when provided; a negative result can never be charged.
export function actionSucceeded(value,predicate,credits){
 if(value===false||value?.ok===false||value?.success===false)return false;
 if(typeof predicate==='function')return predicate(value)===true;
 if(credits>0)return value===true||value?.ok===true||value?.success===true;
 return true;
}
export class LocalCredits {
 constructor(file=CREDIT_DB,{publicKey=RECEIPT_PUBLIC_KEY}={}){
  this.publicKey=publicKey;
  // The daemon is the sole wallet writer. In-memory holds protect concurrent
  // Actions without a debit or persistent unfinished charge on a crash.
  this.holds=new Map();
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  if(fs.existsSync(file)&&!fs.lstatSync(file).isFile())throw Error('Invalid credits database');
  this.db=new DatabaseSync(file);fs.chmodSync(file,0o600);
  this.db.exec(`
   PRAGMA busy_timeout=5000;
   PRAGMA journal_mode=WAL;
   CREATE TABLE IF NOT EXISTS wallet(id TEXT PRIMARY KEY,balance INTEGER NOT NULL CHECK(balance>=0));
   CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY,credits INTEGER NOT NULL,created_at TEXT DEFAULT CURRENT_TIMESTAMP);
   CREATE TABLE IF NOT EXISTS usage(id TEXT PRIMARY KEY,platform TEXT NOT NULL,action TEXT NOT NULL,credits INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('reserved','completed','released')),created_at TEXT DEFAULT CURRENT_TIMESTAMP,finished_at TEXT);
   CREATE TABLE IF NOT EXISTS pending_topups(id TEXT PRIMARY KEY,cents INTEGER NOT NULL,state TEXT NOT NULL DEFAULT 'pending');
  `);
  this.transaction(()=>{if(!this.db.prepare('SELECT id FROM wallet').get())this.db.prepare('INSERT INTO wallet VALUES(?,0)').run(randomUUID())});
 }
 transaction(fn){this.db.exec('BEGIN IMMEDIATE');try{const v=fn();this.db.exec('COMMIT');return v}catch(e){this.db.exec('ROLLBACK');throw e}}
 status(){const w=this.db.prepare('SELECT id,balance FROM wallet').get();
  const usage=this.db.prepare("SELECT date(COALESCE(finished_at,created_at),'localtime') AS day,COUNT(*) AS runs,COALESCE(SUM(credits),0) AS credits FROM usage WHERE state='completed' AND date(COALESCE(finished_at,created_at),'localtime')>=date('now','localtime','-29 days') GROUP BY day ORDER BY day").all();
  return {...w,usage,history:this.db.prepare('SELECT id,platform,action,credits,state,created_at,finished_at FROM usage ORDER BY created_at DESC,rowid DESC LIMIT 100').all(),pending:this.db.prepare("SELECT id,cents FROM pending_topups WHERE state='pending' ORDER BY rowid DESC").all()}}
 reserve(platform,action,credits,id=randomUUID()){
  if(!Number.isSafeInteger(credits)||credits<0||credits>100000||!ID.test(id))throw Error('Invalid credits reservation');
  if(this.holds.has(id)||this.db.prepare('SELECT id FROM usage WHERE id=?').get(id))throw Error('Action reservation already exists');
  const balance=this.db.prepare('SELECT balance FROM wallet').get().balance;
  const held=[...this.holds.values()].reduce((sum,row)=>sum+row.credits,0);
  if(balance-held<credits)throw Error('Insufficient local credits');
  this.holds.set(id,{platform,action,credits,createdAt:new Date().toISOString().slice(0,19).replace("T"," ")});
  return id;
 }
 settle(id,success){
  if(!id)return null;
  const hold=this.holds.get(id),next=success?'completed':'released';
  const result=this.transaction(()=>{
   const row=this.db.prepare('SELECT credits,state FROM usage WHERE id=?').get(id);
   if(row){
    // Legacy pre-debited reservations cannot be safely inferred as a success
    // or failure after a crash. Never debit/refund them automatically.
    if(row.state!==next)throw Error('Local settlement conflict');
    return {charged:success?row.credits:0,balance:this.db.prepare('SELECT balance FROM wallet').get().balance};
   }
   if(!hold)throw Error('Unknown local reservation');
   if(success&&!this.db.prepare('UPDATE wallet SET balance=balance-? WHERE balance>=? RETURNING balance').get(hold.credits,hold.credits))throw Error('Insufficient local credits at settlement');
   this.db.prepare("INSERT INTO usage(id,platform,action,credits,state,created_at,finished_at) VALUES(?,?,?,?,?,?,CURRENT_TIMESTAMP)").run(id,hold.platform,hold.action,hold.credits,next,hold.createdAt);
   return {charged:success?hold.credits:0,balance:this.db.prepare('SELECT balance FROM wallet').get().balance};
  });
  this.holds.delete(id);
  return result;
 }
 importReceipt(receipt){
  if(!receipt||typeof receipt!=='object'||!ID.test(receipt.id||'')||!ID.test(receipt.walletId||'')||receipt.mode!=='test'||![500,1000,2000].includes(receipt.credits)||typeof receipt.signature!=='string'||!/^[a-f0-9]{128}$/.test(receipt.signature))throw Error('Invalid topup receipt');
  const raw=Buffer.from(this.publicKey,'base64');if(raw.length!==32)throw Error('Trusted topup signing key not configured');
  const key=createPublicKey({key:Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),raw]),format:'der',type:'spki'});
  const canonical=JSON.stringify({id:receipt.id,walletId:receipt.walletId,credits:receipt.credits,mode:receipt.mode});
  if(!verify(null,Buffer.from(canonical),key,Buffer.from(receipt.signature,'hex')))throw Error('Invalid receipt signature');
  return this.transaction(()=>{
    if(receipt.walletId!==this.db.prepare('SELECT id FROM wallet').get().id)throw Error('Receipt belongs to a different local wallet');
    const inserted=this.db.prepare('INSERT OR IGNORE INTO receipts(id,credits) VALUES(?,?)').run(receipt.id,receipt.credits);
    if(inserted.changes)this.db.prepare('UPDATE wallet SET balance=balance+?').run(receipt.credits);
    this.db.prepare("UPDATE pending_topups SET state='claimed' WHERE id=?").run(receipt.id);
    return {credited:inserted.changes?receipt.credits:0,balance:this.db.prepare('SELECT balance FROM wallet').get().balance};
  });
 }
 async topup(cents){
  if(![500,1000,2000].includes(cents))throw Error('Invalid topup amount');
  const walletId=this.status().id;
  const id=this.transaction(()=>{
   const pending=this.db.prepare("SELECT id FROM pending_topups WHERE cents=? AND state='pending' ORDER BY rowid DESC LIMIT 1").get(cents);
   if(pending)return pending.id;
   const id=randomUUID();this.db.prepare('INSERT INTO pending_topups(id,cents) VALUES(?,?)').run(id,cents);return id;
  });
  const data=await commerce('topup',{id,walletId,cents});
  if(typeof data.checkoutUrl!=='string'||!data.checkoutUrl.startsWith('https://checkout.stripe.com/'))throw Error('Invalid checkout URL');
  return {id,checkoutUrl:data.checkoutUrl};
 }
 async refresh(){
  const walletId=this.status().id;
  for(const order of this.status().pending){
   const data=await commerce('topup/receipt',{id:order.id,walletId});
   if(data.state==='paid')this.importReceipt(data.receipt);
   else if(['expired','frozen'].includes(data.state))this.db.prepare('UPDATE pending_topups SET state=? WHERE id=?').run(data.state,order.id);
  }
  return this.status();
 }
 close(){this.db.close()}
}
async function commerce(route,body){
 const r=await fetch(COMMERCE_BASE+'/api/v2/'+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(15000)});
 const data=await r.json();if(!r.ok)throw Error(data.error||'Payment service unavailable');return data;
}
let store;
export function localCredits(){return store??=new LocalCredits()}
