// Seals a value typed in Advance → Vault to the daemon's in-memory public key
// (RSA-OAEP SHA-256 wrapping a fresh AES-256-GCM key), so the Extension
// mailbox never holds it in plain text. The daemon side is
// runtime/vault/vault-transport.mjs.
const enc=text=>new TextEncoder().encode(text);
const b64=buf=>btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64=text=>Uint8Array.from(atob(text),c=>c.charCodeAt(0));

export async function sealVaultValue(publicKey,name,value,webcrypto=globalThis.crypto){
  if(typeof publicKey!=='string'||!publicKey)throw Error('WebHelm daemon is not responding');
  const subtle=webcrypto.subtle;
  const wrapping=await subtle.importKey('spki',unb64(publicKey),{name:'RSA-OAEP',hash:'SHA-256'},false,['wrapKey']);
  const key=await subtle.generateKey({name:'AES-GCM',length:256},true,['encrypt']);
  const iv=webcrypto.getRandomValues(new Uint8Array(12));
  const data=await subtle.encrypt({name:'AES-GCM',iv,additionalData:enc('webhelm-vault-entry:'+name)},key,enc(value));
  const wrapped=await subtle.wrapKey('raw',key,wrapping,{name:'RSA-OAEP'});
  return {v:1,key:b64(wrapped),iv:b64(iv),data:b64(data)};
}
