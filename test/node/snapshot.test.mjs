import test from 'node:test';
import assert from 'node:assert/strict';
import {browserSnapshot,mergeSnapshot} from '../../runtime/core/browser/snapshot.mjs';
const rows=[
  {ref:'ds-1-e1',role:'textbox',name:'Fallback',states:{},interactive:true},
  {ref:'ds-1-e2',role:'heading',name:'Heading',states:{},interactive:false},
];
const root={children:[{backendNodeId:42,attributes:['data-ref','ds-1-e1']},{backendNodeId:43,attributes:['data-ref','ds-1-e2']}]};
const ax=[{backendDOMNodeId:42,role:{value:'checkbox'},name:{value:'Computed name'},
  value:{value:'DO_NOT_EXPOSE'},properties:[{name:'checked',value:{value:'true'}},{name:'disabled',value:{value:true}}]}];
test('snapshot joins AX roles, names and states using exact DOM ref and excludes AX values',()=>{
  assert.equal(mergeSnapshot(rows,root,ax),'- checkbox "Computed name" [ref=ds-1-e1] [checked=true] [disabled=true]\n- heading "Heading" [ref=ds-1-e2]');
  assert.equal(mergeSnapshot(rows,root,ax,true),'- checkbox "Computed name" [ref=ds-1-e1] [checked=true] [disabled=true]');
  assert.equal(mergeSnapshot(rows,root,[{...ax[0],ignored:true}],true),'- textbox "Fallback" [ref=ds-1-e1]');
});
test('DOM read removes stale or duplicated references',()=>{
  assert.equal(mergeSnapshot(rows,{children:[]},ax),'');
  assert.equal(mergeSnapshot(rows,{children:[...root.children,{backendNodeId:44,attributes:['data-ref','ds-1-e1']}]},ax),'- heading "Heading" [ref=ds-1-e2]');
});
const session=()=>({session_id:'s',targetId:'a',targets:new Set(['a']),snapshotGeneration:0});
test('unsupported accessibility domain falls back to DOM, preserving reference format',async()=>{
  const s=session();
  assert.equal(await browserSnapshot(s,{evaluate:async()=>rows,cdp:async()=>{throw Error('unsupported')}},true),'- textbox "Fallback" [ref=ds-1-e1]');
  assert.equal(s.snapshotTargetId,'a');
});
test('snapshot binds both CDP reads to selected owned tab and rejects revoked ownership',async()=>{
  const s=session(),calls=[];
  assert.match(await browserSnapshot(s,{evaluate:async()=>rows,cdp:async(_s,method,_params,target)=>{
    calls.push([method,target]);return method.startsWith('Accessibility')?{nodes:ax}:{root};
  }}),/Computed name/);
  assert.deepEqual(calls,[['Accessibility.getFullAXTree','a'],['DOM.getDocument','a']]);
  await assert.rejects(browserSnapshot(s,{evaluate:async()=>rows,cdp:async()=>{s.targetId='b';return {nodes:ax}}}),/Session changed/);
});

test('snapshot renders only explicit DOM values, redaction wins over a value',()=>{
  const controls=[
    {...rows[0],value:'sample "text"'},
    {...rows[1],redacted:true,value:'DO_NOT_EXPOSE'},
    {...rows[0],ref:'ds-1-e3',value:['a','b'],truncated:true},
  ];
  const out=mergeSnapshot(controls,null,[]);
  assert.ok(out.includes('[value='+JSON.stringify(controls[0].value)+']'));
  assert.match(out,/\[value=REDACTED\]/);
  assert.match(out,/\[value=\["a","b"\]\] \[value_truncated=true\]/);
  assert.doesNotMatch(out,/DO_NOT_EXPOSE/);
});
