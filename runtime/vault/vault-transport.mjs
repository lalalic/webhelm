// A value the user types in Advance → Vault crosses the Extension mailbox
// sealed to this daemon: AES-256-GCM under a fresh key, that key wrapped with
// RSA-OAEP (SHA-256) to a key pair that lives only in this daemon's memory.
// The mailbox, Extension storage and any log only ever hold ciphertext, and a
// sealed value is useless once the daemon restarts.
import crypto from 'node:crypto';

let pair=null;
function keyPair(){
  pair??=crypto.generateKeyPairSync('rsa',{modulusLength:2048});
  return pair;
}
export const sealAAD=name=>Buffer.from('webhelm-vault-entry:'+name);
export function vaultTransportKey(){
  return keyPair().publicKey.export({type:'spki',format:'der'}).toString('base64');
}
export function openSealedValue(sealed,name){
  const bad=()=>Error('The Vault value could not be read; reopen Advance → Vault and save again');
  if(!sealed||sealed.v!==1||![sealed.key,sealed.iv,sealed.data].every(v=>typeof v==='string'&&v.length<16384))throw bad();
  try{
    const raw=crypto.privateDecrypt({key:keyPair().privateKey,padding:crypto.constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},Buffer.from(sealed.key,'base64'));
    const data=Buffer.from(sealed.data,'base64');
    if(raw.length!==32||data.length<17)throw bad();
    const d=crypto.createDecipheriv('aes-256-gcm',raw,Buffer.from(sealed.iv,'base64'));
    d.setAAD(sealAAD(name));d.setAuthTag(data.subarray(data.length-16));
    return Buffer.concat([d.update(data.subarray(0,data.length-16)),d.final()]).toString('utf8');
  }catch{throw bad()}
}
// Tests only: forget the key pair, as a daemon restart does.
export function resetVaultTransport(){pair=null}
