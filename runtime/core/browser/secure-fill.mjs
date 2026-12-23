import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Only the trusted Runtime opens a security-input file. Actions and pages
// can request a fill but never receive or inspect the secret bytes.
const err=()=>Error('Security input invalid, expired, already used, or not for this page');
// Gemini redirects use per-connector identifiers, not a fixed callback.
// Keep this strict family synchronized with NeoYOAuth.isGeminiRelay.
const approvedRedirect=uri=>
  /^https:\/\/(chatgpt\.com\/connector_platform_oauth_redirect|claude\.ai\/api\/mcp\/auth_callback|grok\.com\/connectors-oauth-exchange-code\/)$/.test(uri)
  || /^https:\/\/oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com\/[ra]\/user_bound_custom-mcp-(?:[0-9a-f]{24}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.test(uri);
export function securityInputDirectory(localRoot){
  if(typeof localRoot!=='string'||!path.isAbsolute(localRoot))throw err();
  return path.join(localRoot,'security-inputs');
}
const privateFile = st=>st.isFile()&&!st.isSymbolicLink()&&(st.mode&0o077)===0
  &&(typeof process.getuid!=='function'||st.uid===process.getuid());

// V1 (unchanged): a Neo OAuth one-time code for the approved /authorize page.
// V2: a page secret for any HTTPS page, bound to one exact origin and path and
// one password or one-time-code field selector (the Runtime checks the field).
const V2_KEYS='delete_after_use,expires_at,origin,path,purpose,selector,value,version';
export function validateSecurityInput(input,pageURL,now=Date.now()){
  if(!input||typeof input!=='object'||Array.isArray(input)||input.delete_after_use!==true
    ||typeof input.origin!=='string'||typeof input.path!=='string'||typeof input.expires_at!=='string')throw err();
  const expires=Date.parse(input.expires_at);
  if(!Number.isFinite(expires)||expires<=now||expires>now+10*60_000)throw err();
  let page;
  try{page=new URL(pageURL)}catch{throw err()}
  if(page.protocol!=='https:'||page.origin!==input.origin||page.pathname!==input.path)throw err();
  if(input.version===1&&input.purpose==='oauth_authorization'){
    if(typeof input.redirect_uri!=='string'||typeof input.fields?.token!=='string'
      ||input.fields.token.length<16||input.fields.token.length>4096||Object.keys(input.fields).length!==1
      ||page.searchParams.get('redirect_uri')!==input.redirect_uri||page.pathname!=='/authorize'
      ||!approvedRedirect(input.redirect_uri))throw err();
    return {selector:'input[name="token"][type="password"]',secret:input.fields.token,purpose:'oauth_authorization'};
  }
  if(input.version===2&&input.purpose==='page_secret'){
    const keys=Object.keys(input).filter(k=>k!=='session_id').sort().join(',');
    if(keys!==V2_KEYS||typeof input.selector!=='string'||!input.selector.trim()||input.selector.length>512
      ||typeof input.value!=='string'||input.value.length<1||input.value.length>4096
      ||!input.path.startsWith('/')||input.path.startsWith('//'))throw err();
    return {selector:input.selector,secret:input.value,purpose:'page_secret'};
  }
  throw err();
}
export async function secureFillFromFile({
  file,localRoot,pageURL,sessionId,focus,insertText,confirmFilled,
  getCurrentURL=async()=>pageURL,now=Date.now(),
}){
  if(typeof file!=='string'||typeof sessionId!=='string'||!sessionId
    ||typeof focus!=='function'||typeof insertText!=='function')throw err();
  const dir=securityInputDirectory(localRoot),ds=fs.lstatSync(dir,{throwIfNoEntry:false});
  if(!ds||!ds.isDirectory()||ds.isSymbolicLink()||(ds.mode&0o077)!==0
    ||(typeof process.getuid==='function'&&ds.uid!==process.getuid()))throw err();
  if(!path.isAbsolute(file)||path.dirname(file)!==dir
    ||!/^neo-[a-z0-9-]{12,100}\.json$/.test(path.basename(file)))throw err();
  const st=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!st||!privateFile(st)||st.size<60||st.size>16384)throw err();
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  let input;
  try{
    const actual=fs.fstatSync(fd);
    if(!privateFile(actual)||actual.ino!==st.ino||actual.dev!==st.dev)throw err();
    try{input=JSON.parse(fs.readFileSync(fd,{encoding:'utf8'}));}
    catch{throw err()}
  }finally{fs.closeSync(fd)}
  if(typeof input?.session_id==='string'&&input.session_id!==sessionId)throw err();
  const {selector,secret,purpose}=validateSecurityInput(input,pageURL,now);
  // Atomic one-time claim prevents two independent Sessions from filling
  // using the same secret. Failure after claim must never allow a retry.
  const claimed=path.join(dir,'.claimed-'+crypto.randomBytes(16).toString('hex'));
  fs.renameSync(file,claimed);
  try{
    if(await getCurrentURL()!==pageURL)throw err();
    if(await focus(selector,pageURL)!==true)throw err();
    if(await getCurrentURL()!==pageURL)throw err();
    try{
      await insertText(secret);
    }catch{
      // CDP may deliver input and then lose its transport acknowledgement.
      // Reconcile only by a read-only, Session-bound, boolean DOM check;
      // never return the value or retry a potentially successful insertion.
      let confirmed=false;
      try{
        confirmed=typeof confirmFilled==='function'
          &&await getCurrentURL()===pageURL
          &&await confirmFilled(pageURL,selector)===true;
      }catch{}
      if(!confirmed)throw err();
    }
    return {filled:true,consumed:true,purpose};
  }catch{
    // Browser/CDP errors must not echo internal payloads or security input.
    throw err();
  }finally{
    try{fs.unlinkSync(claimed)}catch{}
  }
}
