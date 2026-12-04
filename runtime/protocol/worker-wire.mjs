// Language-neutral JSON wire values. Ordinary JSON stays ordinary JSON.
// Escape the reserved marker in user objects so it cannot forge a wire tag.
export const WIRE_VERSION=1;
export const ASYNC_FD=3;
export const SYNC_FD=4;
export const MAX_FRAME=64*1024*1024;
export const MAX_SYNC_FRAME=2*1024*1024;
const TAG='$wh';
const tag=(type,value)=>value===undefined?{[TAG]:type}:{[TAG]:type,value};
const typeOf=value=>Object.prototype.toString.call(value).slice(8,-1);
const typedArrays=new Map([
  Int8Array,Uint8Array,Uint8ClampedArray,Int16Array,Uint16Array,Int32Array,Uint32Array,
  Float32Array,Float64Array,BigInt64Array,BigUint64Array,
].map(ctor=>[ctor.name,ctor]));

export function encodeValue(value,seen=new Set()){
  if(value===undefined)return tag('undefined');
  if(typeof value==='bigint')return tag('bigint',String(value));
  if(typeof value==='number'){
    if(Object.is(value,-0))return tag('number','-0');
    if(!Number.isFinite(value))return tag('number',String(value));
    return value;
  }
  if(value===null||typeof value==='string'||typeof value==='boolean')return value;
  if(typeof value!=='object')throw Error('Unsupported Worker wire value: '+typeof value);
  if(seen.has(value))throw Error('Cyclic Worker wire value');
  seen.add(value);
  const visit=v=>encodeValue(v,seen);
  try{
    if(Buffer.isBuffer(value))return tag('buffer',value.toString('base64'));
    const type=typeOf(value);
    if(type==='Date')return tag('date',visit(value.getTime()));
    if(type==='Map')return tag('map',[...value].map(([k,v])=>[visit(k),visit(v)]));
    if(type==='Set')return tag('set',[...value].map(visit));
    if(type==='ArrayBuffer'||type==='DataView'||typedArrays.has(type)){
      const bytes=type==='ArrayBuffer'?Buffer.from(value):Buffer.from(value.buffer,value.byteOffset,value.byteLength);
      // Typed arrays use numeric elements, not host-endian bytes.
      if(typedArrays.has(type))return tag(type,Array.from(value,visit));
      return tag(type,bytes.toString('base64'));
    }
    if(type==='RegExp')return tag('regexp',{source:value.source,flags:value.flags});
    if(Array.isArray(value))return Array.from(value,visit);
    const entries=Object.entries(value).map(([k,v])=>[k,visit(v)]);
    return Object.hasOwn(value,TAG)?tag('object',Object.fromEntries(entries)):Object.fromEntries(entries);
  }finally{seen.delete(value);}
}
export function decodeValue(value){
  if(!value||typeof value!=='object')return value;
  if(Array.isArray(value))return value.map(decodeValue);
  const object=v=>Object.fromEntries(Object.entries(v).map(([k,x])=>[k,decodeValue(x)]));
  if(!Object.hasOwn(value,TAG))return object(value);
  const v=value.value;
  switch(value[TAG]){
    case 'undefined':return undefined;
    case 'bigint':return BigInt(v);
    case 'number':
      if(!['-0','NaN','Infinity','-Infinity'].includes(v))throw Error('Invalid Worker wire number');
      return Number(v);
    case 'buffer':return Buffer.from(v,'base64');
    case 'date':return new Date(decodeValue(v));
    case 'map':return new Map(v.map(([k,x])=>[decodeValue(k),decodeValue(x)]));
    case 'set':return new Set(v.map(decodeValue));
    case 'regexp':return new RegExp(v.source,v.flags);
    case 'object':return object(v);
    case 'ArrayBuffer':case 'DataView':{
      const bytes=Uint8Array.from(Buffer.from(v,'base64')).buffer;
      return value[TAG]==='DataView'?new DataView(bytes):bytes;
    }
    default:{
      const ctor=typedArrays.get(value[TAG]);
      if(ctor)return ctor.from(v.map(decodeValue));
      throw Error('Unknown Worker wire tag: '+value[TAG]);
    }
  }
}
export function encodeFrame(message,max=MAX_FRAME){
  const bytes=Buffer.from(JSON.stringify({v:WIRE_VERSION,message:encodeValue(message)})+'\n');
  if(bytes.length>max)throw Error('Worker frame too large');
  return bytes;
}
export function decodeFrame(bytes,max=MAX_FRAME){
  if(bytes.length+1>max)throw Error('Worker frame too large');
  const envelope=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  if(envelope?.v!==WIRE_VERSION||!Object.hasOwn(envelope,'message'))
    throw Error('Unsupported Worker protocol version or envelope');
  const message=decodeValue(envelope.message);
  if(!message||typeof message!=='object'||Array.isArray(message))
    throw Error('Invalid Worker message');
  return message;
}

// Incremental bounded framing. Limit each frame, not a read containing
// several valid frames; UTF-8 is decoded only after the entire frame arrives.
export function createFrameReader(onMessage,max=MAX_FRAME){
  let parts=[],size=0;
  return chunk=>{
    if(!Buffer.isBuffer(chunk))chunk=Buffer.from(chunk);
    let start=0;
    while(start<chunk.length){
      const end=chunk.indexOf(10,start);
      const segment=chunk.subarray(start,end<0?chunk.length:end);
      size+=segment.length;
      if(size+1>max)throw Error('Worker frame too large');
      if(segment.length)parts.push(segment);
      if(end<0)return;
      const frame=Buffer.concat(parts,size);
      parts=[];size=0;start=end+1;
      onMessage(decodeFrame(frame,max));
    }
  };
}

export function createJsonChannel(stream,onMessage,onFailure){
  let failed=false;
  const fail=error=>{
    if(failed)return;
    failed=true;
    onFailure(error);
  };
  const read=createFrameReader(onMessage);
  stream.on('data',chunk=>{if(!failed)try{read(chunk);}catch(error){fail(error);}});
  stream.on('error',fail);
  stream.on('end',()=>fail(Error('Worker channel disconnected')));
  stream.on('close',()=>fail(Error('Worker channel disconnected')));
  return {
    send(message){
      if(failed||stream.destroyed)return Promise.reject(Error('Worker channel disconnected'));
      // Encode before writing: a serialization error is local to this message.
      return new Promise((resolve,reject)=>{
        const frame=encodeFrame(message);
        stream.write(frame,error=>{if(error){reject(error);fail(error);}else resolve();});
      });
    },
  };
}
