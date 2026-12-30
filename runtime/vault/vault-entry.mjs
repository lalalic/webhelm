// Vault entry rules shared by the daemon, the Advance page check and
// secure_fill. An entry is a key and a value; the rest is optional. A title
// tells agents what the entry is, so they pick one by key. Sites keep it to
// those sites and their subdomains: each an HTTPS origin, or a loopback http
// origin for local development. With no sites it fills on any HTTPS page,
// for shared details such as an email or a phone number.
export const ENTRY_NAME=/^[a-z0-9][a-z0-9._-]{0,63}$/;
export const MAX_SITES=20;
// Entries saved by 3.0.47 have one `site`.
export const sitesOf=e=>Array.isArray(e?.sites)?e.sites:e?.site?[e.site]:[];
const LOOPBACK=new Set(['localhost','127.0.0.1','[::1]']);
const IP=/^\[|^\d+(\.\d+){3}$/;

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
  const {name,value}=input;
  const title=input.title??input.note??'';
  if(typeof name!=='string'||!ENTRY_NAME.test(name))throw Error('Vault key: 1–64 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit');
  if(typeof value!=='string'||value.length<1||value.length>4096||value.includes('\0'))throw Error('Vault value must be 1–4096 characters');
  if(typeof title!=='string'||title.length>200)throw Error('Vault title is at most 200 characters');
  const given=sitesOf(input).filter(v=>String(v).trim());
  if(given.length>MAX_SITES)throw Error(`List at most ${MAX_SITES} sites for a Vault entry`);
  const sites=[...new Set(given.map(entryOrigin))];
  return {name,value,sites,...(sites.length?{}:{anySite:true}),...(title?{title}:{})};
}

// What callers outside the Runtime may see. Never the value.
export function entryView(e){
  const title=e.title??e.note,sites=sitesOf(e);
  return {name:e.name,...(title?{title}:{}),sites,anySite:!sites.length,
    ...(e.created_at?{created_at:e.created_at}:{}),...(e.updated_at?{updated_at:e.updated_at}:{})};
}

// With no sites, any HTTPS page (or http on this computer). Otherwise a
// listed origin, or a host under one on the same scheme and port.
export function entryAllowsPage(entry,pageURL){
  let page;
  try{page=new URL(pageURL)}catch{return false}
  const sites=sitesOf(entry);
  if(!sites.length)return page.protocol==='https:'||(page.protocol==='http:'&&LOOPBACK.has(page.hostname));
  return sites.some(listed=>{
    let site;
    try{site=new URL(listed)}catch{return false}
    if(page.origin===site.origin)return true;
    return !IP.test(site.hostname)&&page.protocol===site.protocol&&page.port===site.port
      &&page.hostname.endsWith('.'+site.hostname);
  });
}

// Fields a value may go into: a password or one-time-code input, or a
// single-line text input (drawn masked once filled).
export const TEXT_TYPES=['text','email','tel','url','search','number'];
