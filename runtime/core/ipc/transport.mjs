import path from 'node:path';
import {createHash} from 'node:crypto';

// Unix clients retain the exact historical socket. Windows uses a local
// named pipe with Node/libuv's default owner access (never writableAll).
export function defaultSocket(runtime,platform=process.platform){
 if(platform==='win32'){
  const identity=path.win32.resolve(runtime).toLowerCase();
  return '\\\\.\\pipe\\webhelm-'+createHash('sha256').update(identity).digest('hex').slice(0,40);
 }
 return path.join(runtime,'session-node.sock');
}
export function ipcEndpoint(runtime,{platform=process.platform,override=process.env.WEBHELM_SOCKET}={}){
 const endpoint=override||defaultSocket(runtime,platform);
 if(platform==='win32'&&!/^\\\\\.\\pipe\\[a-zA-Z0-9_.-]+$/.test(endpoint))
  throw Error('Windows IPC requires a local named pipe, not a socket filename or remote host');
 return endpoint;
}
export function isFileSocket(platform=process.platform){return platform!=='win32';}
