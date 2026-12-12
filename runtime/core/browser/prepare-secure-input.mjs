// Metadata-only preparation of a user-owned browser password field.
// The legacy OAuth-specific secure_fill remains unchanged.
const error=()=>Error('Secure input target invalid, unavailable, or changed');
export function validateSecureInputTarget(target) {
  if(!target||typeof target!=='object'||Array.isArray(target)||
    Object.keys(target).sort().join(',')!=='origin,path,selector'||
    typeof target.origin!=='string'||typeof target.path!=='string'||
    typeof target.selector!=='string'||!target.selector.trim()||target.selector.length>512)throw error();
  let url;
  try{url=new URL(target.origin)}catch{throw error()}
  if(url.protocol!=='https:'||url.origin!==target.origin||
     !target.path.startsWith('/')||target.path.startsWith('//')||
     target.path.includes('?')||target.path.includes('#'))throw error();
  return {origin:target.origin,path:target.path,selector:target.selector};
}
export async function prepareSecureInput({target,owned,evaluate}) {
  const {origin,path,selector}=validateSecureInputTarget(target);
  if(typeof owned!=='function'||typeof evaluate!=='function'||!owned())throw error();
  const expression='(()=>{'+
    'if(location.origin!=='+JSON.stringify(origin)+'||location.pathname!=='+JSON.stringify(path)+')return false;'+
    'const nodes=document.querySelectorAll('+JSON.stringify(selector)+');if(nodes.length!==1)return false;'+
    'const e=nodes[0],r=e.getBoundingClientRect(),s=getComputedStyle(e);'+
    'if(!(e instanceof HTMLInputElement)||e.type!=="password"||e.disabled||e.readOnly||e.closest("[inert]")||r.width<=0||r.height<=0||s.visibility!=="visible"||s.display==="none"||document.visibilityState!=="visible")return false;'+
    'e.focus({preventScroll:true});return document.activeElement===e&&e.isConnected&&location.origin==='+JSON.stringify(origin)+'&&location.pathname==='+JSON.stringify(path)+';})()';
  let prepared=false;
  try{prepared=await evaluate(expression)===true}catch{throw error()}
  if(!prepared||!owned())throw error();
  return Object.freeze({version:1,status:'user_input_required',filled:false});
}
