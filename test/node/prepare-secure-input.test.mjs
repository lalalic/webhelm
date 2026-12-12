import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {prepareSecureInput,validateSecureInputTarget} from '../../runtime/core/browser/prepare-secure-input.mjs';
const target={origin:'https://example.test',path:'/settings',selector:'#password'};
function fixture({count=1,type='password',origin=target.origin,disabled=false,visible=true}={}){
 let focused=false;
 const doc={visibilityState:'visible',activeElement:null};
 class Input { constructor(){this.type=type;this.disabled=disabled;this.readOnly=false;this.isConnected=true;} closest(){return null} getBoundingClientRect(){return {width:visible?80:0,height:30}} focus(){focused=true;doc.activeElement=this} get value(){throw Error('must not inspect values')} }
 const e=new Input();
 doc.querySelectorAll=s=>s===target.selector?Array(count).fill(e):[];
 const evaluate=async expr=>vm.runInNewContext(expr,{location:{origin,pathname:target.path},document:doc,HTMLInputElement:Input,getComputedStyle:()=>({visibility:'visible',display:'block'})});
 return {evaluate,focused:()=>focused};
}
test('preparation focuses exact secure field without reading value or submitting',async()=>{
 const f=fixture();
 assert.deepEqual(await prepareSecureInput({target,owned:()=>true,evaluate:f.evaluate}),{version:1,status:'user_input_required',filled:false});
 assert.equal(f.focused(),true);
});
test('invalid target metadata and credential arguments rejected before evaluation',async()=>{
 for(const change of [{origin:'http://example.test'},{origin:'https://example.test/path'},{path:'//other.test'},{selector:''},{value:'dummy'},{credentialRef:'dummy'},{file:'dummy'}]){
   assert.throws(()=>validateSecureInputTarget({...target,...change}),/invalid/);
 }
});
test('wrong origin, ambiguous, nonpassword, disabled and hidden fields fail closed',async()=>{
 for(const opts of [{origin:'https://other.test'},{count:2},{type:'text'},{disabled:true},{visible:false}]){
   const f=fixture(opts);
   await assert.rejects(prepareSecureInput({target,owned:()=>true,evaluate:f.evaluate}),/invalid/);
   assert.equal(f.focused(),false);
 }
});
test('owned tab required before and after mutation; uncertain result is not retried',async()=>{
 let calls=0;
 await assert.rejects(prepareSecureInput({target,owned:()=>false,evaluate:async()=>{calls++;return true}}));
 assert.equal(calls,0);
 let checks=0;
 await assert.rejects(prepareSecureInput({target,owned:()=>++checks===1,evaluate:async()=>{calls++;return true}}));
 assert.equal(calls,1);
});
