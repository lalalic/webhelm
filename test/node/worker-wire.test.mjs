import test from 'node:test';
import assert from 'node:assert/strict';
import {encodeFrame,decodeFrame,createFrameReader} from '../../runtime/protocol/worker-wire.mjs';

const roundtrip=value=>decodeFrame(encodeFrame({value}).subarray(0,-1)).value;
test('JSON wire preserves ordinary and extended values including reserved keys',()=>{
  const input={unicode:'中文😀',args:[undefined,null,false,0,-0,NaN,Infinity,-Infinity],
    bigint:12345678901234567890n,bytes:Buffer.from([0,128,255]),
    date:new Date('2026-01-01T00:00:00Z'),invalidDate:new Date(NaN),
    map:new Map([[undefined,new Set([1,'x'])]]),typed:new Int16Array([-1,256]),
    view:new DataView(Uint8Array.from([7,8]).buffer),regexp:/hello/gi,
    literal:JSON.parse('{"$wh":"undefined","__proto__":{"evil":true}}')};
  // Node 22 deepStrictEqual treats two distinct invalid Dates as unequal;
  // verify the actual wire contract explicitly on every supported Node.
  const {invalidDate,...decoded}=roundtrip(input);
  const {invalidDate:originalInvalidDate,...original}=input;
  assert.ok(invalidDate instanceof Date);
  assert.ok(Number.isNaN(invalidDate.getTime()));
  assert.ok(Number.isNaN(originalInvalidDate.getTime()));
  assert.deepEqual(decoded,original);
  assert.equal(Object.hasOwn(roundtrip(input).literal,'__proto__'),true);
  assert.equal({}.evil,undefined);
  assert.deepEqual(JSON.parse(encodeFrame({type:'ready'})),{v:1,message:{type:'ready'}});
  const shared={a:1};assert.deepEqual(roundtrip([shared,shared]),[shared,shared]);
});
test('framing handles split UTF-8 and multiple frames; limits apply per frame',()=>{
  const messages=[];
  const read=createFrameReader(v=>messages.push(v),100);
  const first=encodeFrame({value:'中文😀'});
  const second=encodeFrame({value:'second'});
  for(const byte of first)read(Buffer.from([byte]));
  read(Buffer.concat([second,second,second]));
  assert.deepEqual(messages,[{value:'中文😀'},...Array(3).fill({value:'second'})]);
});
test('invalid version, malformed UTF-8, unknown tags and oversized/cyclic values fail explicitly',()=>{
  assert.throws(()=>decodeFrame(Buffer.from('{"v":2,"message":{}}')),/version/);
  assert.throws(()=>decodeFrame(Buffer.from([255])),/encoded data|UTF-8/i);
  assert.throws(()=>decodeFrame(Buffer.from('{"v":1,"message":{"$wh":"unknown"}}')),/Unknown Worker wire tag/);
  assert.throws(()=>encodeFrame({text:'x'.repeat(100)},40),/too large/);
  assert.throws(()=>createFrameReader(()=>{},40)(Buffer.alloc(40,65)),/too large/);
  const circular={};circular.self=circular;
  assert.throws(()=>roundtrip(circular),/Cyclic/);
  assert.throws(()=>roundtrip(()=>{}),/Unsupported/);
});
