import test from 'node:test';
import assert from 'node:assert/strict';
import {actionHelperRegistry} from '../../runtime/action-worker/action-helpers.mjs';

const definition={description:'Inspect configured target',effect:'read',outputSchema:{type:'string'},
  execute:async({config})=>config.name};
test('optional export, explicit contracts, validation and bound config',async()=>{
  assert.equal(actionHelperRegistry(undefined),null);
  assert.throws(()=>actionHelperRegistry({invalid:{...definition,effect:'maybe'}}),/Invalid Action Helper/);
  assert.throws(()=>actionHelperRegistry({invalid:{...definition,outputSchema:{type:'string',pattern:'x'}}}),/Unsupported/);
  const registry=actionHelperRegistry({inspect:definition});
  const context={config:{name:'original'}};
  let active=true;
  const bound=registry.bind(context,()=>active);
  const tools=bound.tools();tools[0].name='tampered';
  assert.equal(bound.tools()[0].name,'inspect');
  assert.equal(await bound.invoke('inspect'),'original');
  await assert.rejects(bound.invoke('inspect',{name:'other'}),/Unexpected/);
  await assert.rejects(bound.invoke('constructor'),/Unknown/);
  active=false;
  await assert.rejects(bound.invoke('inspect'),/lease expired/);
  assert.throws(()=>bound.tools(),/lease expired/);
});
test('wrong output, thrown failure, and concurrent invocation fail safely',async()=>{
  let resolve;
  const registry=actionHelperRegistry({
    wrong:{...definition,execute:async()=>3},
    delayed:{...definition,execute:()=>new Promise(r=>{resolve=r;})},
    broken:{...definition,execute:async()=>{throw Error('broken');}},
  });
  const bound=registry.bind({config:{}});
  await assert.rejects(bound.invoke('wrong'),/type mismatch/);
  await assert.rejects(bound.invoke('broken'),/broken/);
  const p=bound.invoke('delayed');
  await assert.rejects(bound.invoke('wrong'),/Await the previous/);
  resolve('done');assert.equal(await p,'done');
});
