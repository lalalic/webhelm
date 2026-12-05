import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
export async function saveFixProposal({dir,root,req,resolved,source,verified}){
  let f;
  try{f=await fs.open(path.join(dir,'fix-proposal.json'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}
  catch(e){if(e.code==='ENOENT')return null;throw e;}
  let proposal;
  try{
    const st=await f.stat();
    if(!st.isFile()||st.size>32768)throw Error('Invalid proposal file');
    const buffer=Buffer.alloc(32769),{bytesRead}=await f.read(buffer,0,buffer.length,0);
    if(bytesRead>32768)throw Error('Proposal too large');
    proposal=JSON.parse(buffer.subarray(0,bytesRead).toString('utf8'));
  }finally{await f.close();}
  const required=['diagnosis','solution','evidence'],allowed=[...required,'test'];
  if(!proposal||typeof proposal!=='object'||Array.isArray(proposal)||required.some(k=>!Object.hasOwn(proposal,k))||
    Object.entries(proposal).some(([k,v])=>!allowed.includes(k)||typeof v!=='string'||!v.trim()||Buffer.byteLength(v)>8192))throw Error('Invalid proposal');
  const dest=path.join(root,'healagent-fixes');
  await fs.mkdir(dest,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
  const st=await fs.lstat(dest);
  if(!st.isDirectory()||(process.platform!=='win32'&&(st.mode&0o077)))throw Error('Proposal directory must be private');
  const created_at=Date.now(),file=path.join(dest,created_at+'-'+randomUUID()+'.json'),temp=file+'.tmp';
  const record={schema:'webhelm.healagent.fix.v1',created_at,platform:req.platform,action:req.action,action_file:resolved.file,
    source_sha256:createHash('sha256').update(source).digest('hex'),recovery_verified:verified,status:'proposed',proposal};
  try{await fs.writeFile(temp,JSON.stringify(record)+'\n',{mode:0o600,flag:'wx'});await fs.rename(temp,file);}
  finally{await fs.rm(temp,{force:true});}
  return file;
}
