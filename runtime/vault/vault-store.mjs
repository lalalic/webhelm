// A Profile's Vault: named secrets the user saves in Extension Advance → Vault,
// for secure_fill to type into one site's field. Only the daemon of that
// Profile opens it. Agents, Actions and the CLI see entry names and sites,
// never values, and have no way to add, change or delete an entry.
//
// Storage: one AES-256-GCM file per Profile (<local>/vault/vault.json, 0700
// directory, 0600 file). Its 256-bit key is kept apart from the file: in the
// macOS login Keychain (service "WebHelm Vault", account = the Vault's random
// id), elsewhere in a 0600 <config>/vault.key. The random id, not the Profile
// name, names the key and is the cipher's associated data, so a Profile
// rename keeps its Vault and a file swapped from elsewhere fails to open.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {validEntry,entryView} from './vault-entry.mjs';

const SERVICE=process.env.WEBHELM_VAULT_KEYCHAIN_SERVICE||'WebHelm Vault';
const ID=/^[a-f0-9]{32}$/;
const fail=()=>Error('Vault unavailable or damaged');

export const vaultPaths=layout=>({dir:path.join(layout.local,'vault'),file:path.join(layout.local,'vault','vault.json'),keyFile:path.join(layout.config,'vault.key')});

const ownPrivate=(st,mode)=>!!st&&!st.isSymbolicLink()&&(st.mode&0o077)===0&&(st.mode&0o700)===mode
  &&(typeof process.getuid!=='function'||st.uid===process.getuid());

// Key stores. The Keychain item is created by /usr/bin/security over its
// stdin, so the key never appears in a process listing.
export const keychainKeys={
  read(id){
    try{
      const hex=execFileSync('/usr/bin/security',['find-generic-password','-s',SERVICE,'-a',id,'-w'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
      return /^[a-f0-9]{64}$/.test(hex)?Buffer.from(hex,'hex'):null;
    }catch{return null}
  },
  write(id,key){
    const r=spawnSync('/usr/bin/security',['-i'],{input:`add-generic-password -U -s "${SERVICE}" -a ${id} -l "${SERVICE}" -w ${key.toString('hex')}\n`,stdio:['pipe','ignore','ignore']});
    if(r.status!==0||!this.read(id)?.equals(key))throw fail();
  },
  remove(id){spawnSync('/usr/bin/security',['delete-generic-password','-s',SERVICE,'-a',id],{stdio:'ignore'})},
};
export const fileKeys=keyFile=>({
  read(id){
    const st=fs.lstatSync(keyFile,{throwIfNoEntry:false});
    if(!st)return null;
    if(!st.isFile()||!ownPrivate(st,0o600))throw fail();
    const [fileId,hex]=fs.readFileSync(keyFile,'utf8').trim().split(':');
    return fileId===id&&/^[a-f0-9]{64}$/.test(hex||'')?Buffer.from(hex,'hex'):null;
  },
  write(id,key){
    fs.mkdirSync(path.dirname(keyFile),{recursive:true,mode:0o700});
    const tmp=keyFile+'.'+crypto.randomBytes(6).toString('hex');
    fs.writeFileSync(tmp,id+':'+key.toString('hex')+'\n',{mode:0o600,flag:'wx'});
    fs.renameSync(tmp,keyFile);
  },
  remove(){fs.rmSync(keyFile,{force:true})},
});
export function defaultKeys(layout){
  const kind=process.env.WEBHELM_VAULT_KEYSTORE||(process.platform==='darwin'?'keychain':'file');
  return kind==='keychain'?keychainKeys:fileKeys(vaultPaths(layout).keyFile);
}

function seal(key,id,payload){
  const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',key,iv);
  c.setAAD(Buffer.from('webhelm-vault/v1:'+id));
  const data=Buffer.concat([c.update(JSON.stringify(payload),'utf8'),c.final()]);
  return {version:1,id,iv:iv.toString('base64'),tag:c.getAuthTag().toString('base64'),data:data.toString('base64')};
}
function unseal(key,box){
  try{
    const d=crypto.createDecipheriv('aes-256-gcm',key,Buffer.from(box.iv,'base64'));
    d.setAAD(Buffer.from('webhelm-vault/v1:'+box.id));d.setAuthTag(Buffer.from(box.tag,'base64'));
    const payload=JSON.parse(Buffer.concat([d.update(Buffer.from(box.data,'base64')),d.final()]).toString('utf8'));
    if(!Array.isArray(payload?.entries))throw fail();
    return payload;
  }catch{throw fail()}
}

export function openVault(layout,{keys=defaultKeys(layout),now=()=>new Date().toISOString()}={}){
  const {dir,file}=vaultPaths(layout);
  function readBox(){
    const ds=fs.lstatSync(dir,{throwIfNoEntry:false});
    if(!ds)return null;
    if(!ds.isDirectory()||!ownPrivate(ds,0o700))throw fail();
    const st=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!st)return null;
    if(!st.isFile()||!ownPrivate(st,0o600)||st.size>1_048_576)throw fail();
    let box;
    try{box=JSON.parse(fs.readFileSync(file,'utf8'))}catch{throw fail()}
    if(box?.version!==1||!ID.test(box.id||''))throw fail();
    return box;
  }
  function load(){
    const box=readBox();
    if(!box)return {id:null,key:null,entries:[]};
    const key=keys.read(box.id);
    if(!key)throw fail();
    return {id:box.id,key,entries:unseal(key,box).entries};
  }
  function store(state,entries){
    let {id,key}=state;
    if(!id){
      id=crypto.randomBytes(16).toString('hex');key=crypto.randomBytes(32);
      keys.write(id,key);
    }
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    if(!ownPrivate(fs.lstatSync(dir),0o700))throw fail();
    const tmp=path.join(dir,'.vault-'+crypto.randomBytes(6).toString('hex'));
    fs.writeFileSync(tmp,JSON.stringify(seal(key,id,{entries})),{mode:0o600,flag:'wx'});
    fs.renameSync(tmp,file);
  }
  return {
    // Names, sites and kinds only: what an agent may see.
    list(){return load().entries.map(entryView).sort((a,b)=>a.name.localeCompare(b.name))},
    // The user's own save, from Advance. A new value is required for a new
    // entry; an existing entry keeps its value when none is given.
    save(input){
      const state=load(),old=state.entries.find(e=>e.name===input?.name);
      const entry=validEntry({...input,value:input?.value??old?.value});
      const at=now();
      const next={...entry,created_at:old?.created_at||at,updated_at:at};
      store(state,[...state.entries.filter(e=>e.name!==entry.name),next]);
      return entryView(next);
    },
    remove(name){
      const state=load();
      if(!state.entries.some(e=>e.name===name))throw Error('No Vault entry named '+name);
      store(state,state.entries.filter(e=>e.name!==name));
      return {removed:name};
    },
    // Runtime-only: the full entry for secure_fill. Never return it to a caller.
    entry(name){return load().entries.find(e=>e.name===name)||null},
    // Profile deletion: forget the key so the file cannot be opened again.
    destroy(){
      let box=null;
      try{box=readBox()}catch{}
      if(box)keys.remove(box.id);
      fs.rmSync(dir,{recursive:true,force:true});
    },
  };
}
