import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeActionReceipt,withActionReceipt} from '../../runtime/action-sdk/action-receipt.mjs';
test('normalize omitted optional fields while preserving JSON values',async()=>{
 const value={id:undefined,answer:null,nested:{a:undefined,b:false},rows:[{v:0}]};
 assert.deepEqual(normalizeActionReceipt(value),{answer:null,nested:{b:false},rows:[{v:0}]});
 assert.equal(Object.hasOwn(value,'id'),true);
 const run=withActionReceipt({run:async()=>value,verify:()=>true});
 assert.deepEqual(await run.run({}),normalizeActionReceipt(value));
 assert.equal(run.verify(),true);
});
test('reject non-JSON values rather than masking invalid results',()=>{
 for(const value of [undefined,NaN,Infinity,1n,new Date(),[undefined],()=>1]){
  assert.throws(()=>normalizeActionReceipt(value),/non-JSON/);
 }
 const cycle={};cycle.self=cycle;
 assert.throws(()=>normalizeActionReceipt(cycle),/non-JSON/);
});
