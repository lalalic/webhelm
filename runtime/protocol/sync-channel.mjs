import fs from 'node:fs';
import {SYNC_FD,MAX_SYNC_FRAME,encodeFrame,decodeFrame,createFrameReader} from './worker-wire.mjs';

// Blocking reads are confined to the isolated worker, never Core.
const sleepCell=new Int32Array(new SharedArrayBuffer(4));
const pause=()=>Atomics.wait(sleepCell,0,0,1);
function retry(fn) {
  for(;;) {
    try{return fn();}
    catch(error){if(!['EAGAIN','EWOULDBLOCK','EINTR'].includes(error.code))throw error;pause();}
  }
}
export function createSyncClient(fd=SYNC_FD) {
  let remainder=Buffer.alloc(0);
  return message=>{
    const payload=encodeFrame(message,MAX_SYNC_FRAME);
    for(let offset=0;offset<payload.length;){
      const n=retry(()=>fs.writeSync(fd,payload,offset,payload.length-offset));
      if(!n)throw Error('Worker synchronous channel closed');
      offset+=n;
    }
    const chunk=Buffer.alloc(8192);
    while(true){
      const end=remainder.indexOf(10);
      if(end!==-1){
        const reply=decodeFrame(remainder.subarray(0,end),MAX_SYNC_FRAME);
        remainder=remainder.subarray(end+1);
        if(reply.error)throw Error(reply.error);
        return reply.value;
      }
      const n=retry(()=>fs.readSync(fd,chunk,0,chunk.length,null));
      if(!n)throw Error('Worker synchronous channel closed');
      remainder=Buffer.concat([remainder,chunk.subarray(0,n)]);
      if(remainder.length>=MAX_SYNC_FRAME&&remainder.indexOf(10)<0)throw Error('Worker synchronous response too large');
    }
  };
}

export function serveSyncChannel(stream,handle,onError) {
  let failed=false;
  const fail=error=>{if(!failed){failed=true;onError(error);}};
  const read=createFrameReader(message=>{
    let response;
    try{response={value:handle(message)};}
    catch(error){response={error:String(error?.message||error)};}
    let payload;
    try{payload=encodeFrame(response,MAX_SYNC_FRAME);}
    catch(error){payload=encodeFrame({error:error.message},MAX_SYNC_FRAME);}
    stream.write(payload,error=>{if(error)fail(error);});
  },MAX_SYNC_FRAME);
  stream.on('error',fail);
  stream.on('data',chunk=>{if(!failed)try{read(chunk);}catch(error){fail(error);}});
}
