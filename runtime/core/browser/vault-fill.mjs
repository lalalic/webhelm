// secure_fill({vault, selector}): type a Vault entry into one field of the
// Session's page. The agent names the entry; only this Runtime reads its
// value, and only status returns. The page must be the entry's own site.
//
// After a fill, the tab holds a value the agent must not read, so js,
// js_in_frame and custom Helper CDP are refused in the Session until that
// page navigates (a submitted form, goto_url) or its tab closes. Snapshots already redact the field;
// a text-kind field is also drawn masked so a screenshot cannot show it.
import {openVault} from '../../vault/vault-store.mjs';
import {ENTRY_NAME,TEXT_TYPES,entryAllowsPage,sitesOf} from '../../vault/vault-entry.mjs';

const LOCKED='A tab of this Session holds a value secure_fill typed from the Vault; js, js_in_frame and custom Helper CDP are off until that page navigates or its tab closes';

async function loaderId(cdp,s,target){
  const {frameTree}=await cdp(s,'Page.getFrameTree',{},target);
  return frameTree?.frame?.loaderId||null;
}
// Throws while any tab of this Session still shows the document a Vault value
// was typed into. Every tab counts, because a same-origin tab the Session
// opened could reach the filled one through window.opener.
export async function assertVaultUnlocked(s,cdp,_target){
  for(const [tab,held] of s.vaultFilled||[]){
    if(!s.targets?.has(tab)){s.vaultFilled.delete(tab);continue}
    let current=null;
    try{current=await loaderId(cdp,s,tab)}catch{throw Error(LOCKED)}
    if(current&&current===held)throw Error(LOCKED);
    s.vaultFilled.delete(tab);
  }
}

export function focusExpression(url,selector,kind){
  return `(()=>{
    if(location.href!==${JSON.stringify(url)})return 'page';
    const fields=[...document.querySelectorAll(${JSON.stringify(selector)})]
      .filter(e=>{const b=e.getBoundingClientRect();return b.width>0&&b.height>0});
    if(fields.length!==1)return 'count';
    const f=fields[0],auto=(f.getAttribute('autocomplete')||'').split(/\\s+/);
    if(!(f instanceof HTMLInputElement)||f.disabled||f.readOnly)return 'field';
    const secret=f.type==='password'||auto.includes('one-time-code');
    if(!secret&&!(${JSON.stringify(kind)}==='text'&&${JSON.stringify(TEXT_TYPES)}.includes(f.type)))return 'field';
    if(f.value!=='')return 'filled';
    f.setAttribute('data-webhelm-secure-input','');
    if(f.type!=='password')f.style.setProperty('-webkit-text-security','disc','important');
    f.focus();
    return document.activeElement===f?'ok':'focus';
  })()`;
}
const FIELD_ERRORS={
  page:'The page changed before the Vault value could be typed',
  count:'The selector must match exactly one visible field',
  field:'The field must be an enabled password or one-time-code input (or, for a text entry, a single-line text input)',
  filled:'The field already has a value; secure_fill types only into an empty field',
  focus:'The field could not be focused',
};

export async function vaultSecureFill(s,{evaluate,cdp,layout,openVaultFn=openVault},input){
  const target=s.targetId;
  const {vault:name,selector}=input||{};
  if(typeof name!=='string'||!ENTRY_NAME.test(name))throw Error('secure_fill needs {vault: entry name, selector}');
  if(typeof selector!=='string'||!selector.trim()||selector.length>512)throw Error('secure_fill needs a CSS selector for the field');
  const owned=()=>!s.poisoned&&!s.closing&&s.targetId===target&&s.targets.has(target);
  if(!owned())throw Error('secure_fill needs an owned active Session Tab');
  const pageURL=await evaluate(s,'location.href',target);
  const entry=openVaultFn(layout).entry(name);
  if(!entry)throw Error(`No Vault entry named ${name}; the user adds entries in Extension Advance → Vault`);
  if(!entryAllowsPage(entry,pageURL))throw Error(`Vault entry ${name} is for ${entry.anySite?'HTTPS pages':sitesOf(entry).join(', ')}${entry.subdomains?' and their subdomains':''}, not this page; the user can add this site to the entry in Extension Advance → Vault`);
  const focused=await evaluate(s,focusExpression(pageURL,selector,entry.kind),target);
  if(focused!=='ok')throw Error(FIELD_ERRORS[focused]||FIELD_ERRORS.focus);
  if(!owned()||await evaluate(s,'location.href',target)!==pageURL)throw Error(FIELD_ERRORS.page);
  const held=await loaderId(cdp,s,target);
  s.vaultFilled??=new Map();
  // Lock before typing: a failed or ambiguous insert must not unlock reads.
  s.vaultFilled.set(target,held);
  s.demoOperationSuppressed=true;
  try{await cdp(s,'Input.insertText',{text:entry.value},target)}
  catch{
    // CDP can deliver the text and lose its acknowledgement. Check by a
    // boolean only and never type twice.
    const ok=await evaluate(s,`(()=>{const f=document.querySelector('[data-webhelm-secure-input]');return !!f&&f.value.length>0})()`,target).catch(()=>false);
    if(ok!==true)throw Error('The Vault value could not be typed; check the field before trying again');
  }finally{s.demoOperationSuppressed=false}
  return {filled:true,vault:name,kind:entry.kind};
}
