import fs from 'node:fs';
import path from 'node:path';
// Shared lock with the existing engine selector. Never remove an unknown
// or live owner's receipt, even for an explicitly forced upgrade.
export function acquireMaintenanceLock(runtime){
 fs.mkdirSync(runtime,{recursive:true,mode:0o700});
 const file=path.join(runtime,'auto-upgrade.lock');
 for(let n=0;n<2;n++){
  let fd;
  try{fd=fs.openSync(file,'wx',0o600);}
  catch(e){
   if(e.code!=='EEXIST')throw e;
   const st=fs.lstatSync(file);
   if(!st.isFile()||(process.platform!=='win32'&&(st.uid!==process.getuid()||st.mode&0o077)))throw Error('Invalid maintenance ownership receipt');
   const owner=Number(fs.readFileSync(file,'utf8'));
   if(!Number.isSafeInteger(owner)||owner<=1)return null;
   try{process.kill(owner,0);return null;}
   catch(error){if(error.code!=='ESRCH')return null;}
   fs.unlinkSync(file);continue;
  }
  try{fs.writeFileSync(fd,String(process.pid));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  return ()=>{if(fs.existsSync(file)&&fs.readFileSync(file,'utf8')===String(process.pid))fs.unlinkSync(file);};
 }
 return null;
}
