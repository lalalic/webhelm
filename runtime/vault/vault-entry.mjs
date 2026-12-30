// Vault entry rules shared by the daemon, the Advance page check and
// secure_fill. An entry belongs to one site: an HTTPS origin (or a loopback
// http origin for local development), optionally with its subdomains.
export const ENTRY_NAME=/^[a-z0-9][a-z0-9._-]{0,63}$/;
export const KINDS=['secret','text'];
const LOOPBACK=new Set(['localhost','127.0.0.1','[::1]']);

export function entryOrigin(value){
  let url;
  try{url=new URL(String(value||'').trim())}catch{throw Error('Vault site must be a web address such as https://example.com')}
  const local=url.protocol==='http:'&&LOOPBACK.has(url.hostname);
  if((url.protocol!=='https:'&&!local)||url.username||url.password)
    throw Error('Vault site must be an HTTPS address (http only for localhost)');
  return url.origin;
}

export function validEntry(input){
  if(!input||typeof input!=='object'||Array.isArray(input))throw Error('Invalid Vault entry');
  const {name,site,subdomains=false,kind='secret',value,note=''}=input;
  if(typeof name!=='string'||!ENTRY_NAME.test(name))throw Error('Vault entry name: 1–64 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit');
  if(typeof subdomains!=='boolean')throw Error('Invalid Vault subdomain choice');
  if(!KINDS.includes(kind))throw Error('Vault entry kind must be secret or text');
  if(typeof value!=='string'||value.length<1||value.length>4096||value.includes('\0'))throw Error('Vault value must be 1–4096 characters');
  if(typeof note!=='string'||note.length>200)throw Error('Vault note is at most 200 characters');
  const origin=entryOrigin(site);
  if(subdomains&&/^\[|^\d+(\.\d+){3}$/.test(new URL(origin).hostname))throw Error('Subdomains need a domain name, not an IP address');
  return {name,site:origin,subdomains,kind,value,...(note?{note}:{})};
}

// What callers outside the Runtime may see. Never the value.
export function entryView(e){
  return {name:e.name,site:e.site,subdomains:!!e.subdomains,kind:e.kind,...(e.note?{note:e.note}:{}),
    ...(e.created_at?{created_at:e.created_at}:{}),...(e.updated_at?{updated_at:e.updated_at}:{})};
}

// The entry's own site only: the exact origin, or with subdomains on, a
// host under it on the same scheme and port.
export function entryAllowsPage(entry,pageURL){
  let page,site;
  try{page=new URL(pageURL);site=new URL(entry.site)}catch{return false}
  if(page.origin===site.origin)return true;
  return !!entry.subdomains&&page.protocol===site.protocol&&page.port===site.port
    &&page.hostname.endsWith('.'+site.hostname);
}

// Which fields each kind may go into. A secret goes only into a password or
// one-time-code input; text also into a plain single-line text input.
export const TEXT_TYPES=['text','email','tel','url','search','number'];
