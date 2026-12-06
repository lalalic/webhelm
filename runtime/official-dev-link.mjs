// Explicit, device-local maintainer opt-in. Normal Pack installs stay immutable.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';

const SLUG='webhelm-actions',SHA=/^[a-f0-9]{40}$/;
const marker=root=>path.join(root,SLUG,'development.json');
const current=root=>path.join(root,SLUG,'current');
const git=(dir,...args)=>execFileSync('git',['-C',dir,...args],{encoding:'utf8',timeout:3000,stdio:['ignore','pipe','pipe']}).trim();
function exists(file){try{fs.lstatSync(file);return true}catch(e){if(e.code==='ENOENT')return false;throw e}}
function swapLink(file,target){
 const tmp=file+'.'+randomUUID()+'.tmp';
 try{fs.symlinkSync(target,tmp,'dir');fs.renameSync(tmp,file)}finally{fs.rmSync(tmp,{force:true})}
}
export function linkedOfficialCheckout(root){
 const file=marker(root);
 if(!exists(file))return null;
 if(!fs.lstatSync(file).isFile())throw Error('Invalid Official development marker');
 const v=JSON.parse(fs.readFileSync(file,'utf8'));
 if(v.schema!==1||typeof v.checkout!=='string'||!path.isAbsolute(v.checkout)||!fs.lstatSync(current(root)).isSymbolicLink()||
    fs.realpathSync(current(root))!==v.checkout||!fs.statSync(path.join(v.checkout,'platforms')).isDirectory())
  throw Error('Official development link does not match its receipt');
 return v;
}
export function linkedOfficialRevision(root){
 const link=linkedOfficialCheckout(root);
 if(!link)return null;
 const revision=git(link.checkout,'rev-parse','HEAD');
 if(!SHA.test(revision))throw Error('Invalid Official development revision');
 return revision;
}
export function assertImmutablePack(root){
 if(exists(marker(root)))throw Error('Official Pack is linked to a developer checkout; unlink before installing or rolling back');
}
export function linkOfficialCheckout(root,checkout){
 const dir=fs.realpathSync(checkout),origin=git(dir,'remote','get-url','origin');
 if(git(dir,'rev-parse','--show-toplevel')!==dir||
    !['https://github.com/lalalic/webhelm-actions.git','git@github.com:lalalic/webhelm-actions.git','ssh://git@github.com/lalalic/webhelm-actions.git'].includes(origin)||
    !fs.statSync(path.join(dir,'platforms')).isDirectory())
  throw Error('Expected a trusted Official webhelm-actions Git checkout');
 const prior=linkedOfficialCheckout(root);
 if(prior){if(prior.checkout!==dir)throw Error('Unlink the existing development checkout first');return {...prior,version:linkedOfficialRevision(root)}}
 const base=path.join(root,SLUG),file=current(root);
 fs.mkdirSync(base,{recursive:true,mode:0o700});
 let previous=null;
 if(exists(file)){
  if(!fs.lstatSync(file).isSymbolicLink())throw Error('Unexpected Official Pack current entry');
  previous=fs.realpathSync(file);
  if(!SHA.test(path.basename(previous))||previous!==path.join(fs.realpathSync(path.join(base,'versions')),path.basename(previous)))
   throw Error('Unexpected Official Pack current target');
 }
 const receipt={schema:1,checkout:dir,previous};
 fs.writeFileSync(marker(root),JSON.stringify(receipt)+'\n',{flag:'wx',mode:0o600});
 try{swapLink(file,dir)}catch(e){fs.unlinkSync(marker(root));throw e}
 return {...receipt,version:linkedOfficialRevision(root)};
}
export function unlinkOfficialCheckout(root){
 const receipt=linkedOfficialCheckout(root);
 if(!receipt)return {unlinked:false};
 if(receipt.previous){
  const previous=receipt.previous,base=path.join(root,SLUG,'versions');
  if(!SHA.test(path.basename(previous))||fs.realpathSync(previous)!==path.join(fs.realpathSync(base),path.basename(previous)))
   throw Error('Previous immutable Official release is unavailable');
  swapLink(current(root),previous);
 }else fs.unlinkSync(current(root));
 fs.unlinkSync(marker(root));return {unlinked:true,restored:receipt.previous};
}

// A TypeScript developer checkout serves its signed build, not raw TS.
export function linkedOfficialBundle(root){
 const link=linkedOfficialCheckout(root);
 if(!link)return null;
 const dir=path.join(link.checkout,'dist','current');
 if(!exists(dir))return null;
 const real=fs.realpathSync(dir),versions=path.join(link.checkout,'dist','versions');
 if(!SHA.test(path.basename(real))||real!==path.join(fs.realpathSync(versions),path.basename(real)))
  throw Error('Invalid Official development build target');
 return real;
}
