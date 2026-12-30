// Vault entry rules shared by the daemon, the Advance page check and
// secure_fill. An entry holds one value for the sites the user lists (the
// same login or company detail is often used on several): each an HTTPS
// origin (or a loopback http origin for local development), optionally with
// their subdomains. Sites are optional: with none listed, it fills on any
// HTTPS page, for shared details such as an email or phone. A title tells agents what
// the entry is, so they can pick one by name.
export const ENTRY_NAME=/^[a-z0-9][a-z0-9._-]{0,63}$/;
export const KINDS=['secret','text'];
export const MAX_SITES=20;
// Entries saved by 3.0.47 have one `site`.
export const sitesOf=e=>Array.isArray(e?.sites)?e.sites:e?.site?[e.site]:[];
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
  const {name,subdomains=false,kind='secret',value}=input;
  const title=input.title??input.note??'';
  if(typeof name!=='string'||!ENTRY_NAME.test(name))throw Error('Vault entry name: 1–64 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit');
  if(typeof subdomains!=='boolean')throw Error('Invalid Vault subdomain choice');
  if(!KINDS.includes(kind))throw Error('Vault entry kind must be secret or text');
  if(typeof value!=='string'||value.length<1||value.length>4096||value.includes('\0'))throw Error('Vault value must be 1–4096 characters');
  if(typeof title!=='string'||title.length>200)throw Error('Vault title is at most 200 characters');
  // Sites are optional: with none listed, the entry fills on any HTTPS page.
  const given=sitesOf(input).filter(v=>String(v).trim());
  if(!given.length)return {name,sites:[],anySite:true,subdomains:false,kind,value,...(title?{title}:{})};
  if(given.length>MAX_SITES)throw Error(`List at most ${MAX_SITES} sites for a Vault entry`);
  const sites=[...new Set(given.map(entryOrigin))];
  if(subdomains&&sites.some(o=>/^\[|^\d+(\.\d+){3}$/.test(new URL(o).hostname)))throw Error('Subdomains need domain names, not IP addresses');
  return {name,sites,subdomains,kind,value,...(title?{title}:{})};
}

// What callers outside the Runtime may see. Never the value.
export function entryView(e){
  const title=e.title??e.note;
  return {name:e.name,...(title?{title}:{}),sites:sitesOf(e),anySite:!!e.anySite,subdomains:!!e.subdomains,kind:e.kind,
    ...(e.created_at?{created_at:e.created_at}:{}),...(e.updated_at?{updated_at:e.updated_at}:{})};
}

// The entry's own sites only: an exact listed origin, or with subdomains on,
// a host under one on the same scheme and port.
export function entryAllowsPage(entry,pageURL){
  let page;
  try{page=new URL(pageURL)}catch{return false}
  // Any site still means a secure page: HTTPS, or http on this computer.
  if(entry.anySite)return page.protocol==='https:'||(page.protocol==='http:'&&LOOPBACK.has(page.hostname));
  return sitesOf(entry).some(listed=>{
    let site;
    try{site=new URL(listed)}catch{return false}
    if(page.origin===site.origin)return true;
    return !!entry.subdomains&&page.protocol===site.protocol&&page.port===site.port
      &&page.hostname.endsWith('.'+site.hostname);
  });
}

// Which fields each kind may go into. A secret goes only into a password or
// one-time-code input; text also into a plain single-line text input.
export const TEXT_TYPES=['text','email','tel','url','search','number'];
