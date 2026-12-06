// An omitted optional object field is ordinary JSON. Preserve every actual
// value and reject non-JSON data instead of silently coercing it.
export function normalizeActionReceipt(value,seen=new Set()){
 if(value===null||typeof value==='string'||typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value))return value;
 if(typeof value!=='object'||seen.has(value))throw Error('Action returned a non-JSON value');
 seen.add(value);
 try{
  if(Array.isArray(value))return Array.from(value,v=>normalizeActionReceipt(v,seen));
  const proto=Object.getPrototypeOf(value);
  if(proto!==Object.prototype&&proto!==null)throw Error('Action returned a non-JSON object');
  return Object.fromEntries(Object.entries(value).filter(([,v])=>v!==undefined).map(([k,v])=>[k,normalizeActionReceipt(v,seen)]));
 }finally{seen.delete(value)}
}
export function withActionReceipt(module){
 const runner=module.run??module.default;
 if(typeof runner!=='function')throw Error('Missing Action runner');
 const wrapped=async ctx=>normalizeActionReceipt(await runner(ctx));
 return {...module,...(module.run?{run:wrapped}:{default:wrapped})};
}
