import {templateConfig} from "./healagent-template.mjs";
// JSON Schema subset: deliberately reject unsupported keywords, rather than
// silently accepting a contract whose assertions we do not implement.
const kinds=new Set(['object','array','string','number','integer','boolean','null']);
const keywords=new Set(['type','properties','required','items','additionalProperties','enum','const','description','title']);
const object=v=>v!==null&&typeof v==='object'&&(Object.getPrototypeOf(v)===Object.prototype||Object.getPrototypeOf(v)===null);
const own=(o,k)=>Object.hasOwn(o,k);
export function validateOutputSchema(schema,path='output',depth=0){
  if(!object(schema)||depth>20)throw Error('Invalid Action output schema at '+path);
  for(const k of Object.keys(schema))if(!keywords.has(k))throw Error('Unsupported Action output keyword '+path+'.'+k);
  const types=Array.isArray(schema.type)?schema.type:[schema.type];
  if(!types.length||types.some(t=>!kinds.has(t)))throw Error('Invalid Action output type at '+path);
  if(own(schema,'properties')){
    if(!types.includes('object')||!object(schema.properties))throw Error('Invalid properties at '+path);
    for(const [k,v] of Object.entries(schema.properties))validateOutputSchema(v,path+'.'+k,depth+1);
  }
  if(own(schema,'required')&&(!types.includes('object')||!Array.isArray(schema.required)||schema.required.some(k=>typeof k!=='string'||!own(schema.properties??{},k))))throw Error('Invalid required at '+path);
  if(own(schema,'additionalProperties')&&(!types.includes('object')||typeof schema.additionalProperties!=='boolean'))throw Error('Invalid additionalProperties at '+path);
  if(own(schema,'items')){
    if(!types.includes('array'))throw Error('Invalid items at '+path);
    validateOutputSchema(schema.items,path+'[]',depth+1);
  }
  if(own(schema,'enum')&&(!Array.isArray(schema.enum)||!schema.enum.length))throw Error('Invalid enum at '+path);
}
function matches(type,value){
  switch(type){
    case 'object':return object(value);
    case 'array':return Array.isArray(value);
    case 'null':return value===null;
    case 'integer':return Number.isSafeInteger(value);
    case 'number':return typeof value==='number'&&Number.isFinite(value);
    default:return typeof value===type;
  }
}
const equal=(a,b)=>{
  if(a===b)return true;
  if(Array.isArray(a))return Array.isArray(b)&&a.length===b.length&&a.every((v,i)=>equal(v,b[i]));
  return object(a)&&object(b)&&Object.keys(a).length===Object.keys(b).length&&Object.keys(a).every(k=>own(b,k)&&equal(a[k],b[k]));
};
function assertJSON(value,path){
  if(value===null||typeof value==='string'||typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value))return;
  if(Array.isArray(value)){value.forEach((v,i)=>assertJSON(v,path+'['+i+']'));return;}
  if(object(value)){for(const [k,v] of Object.entries(value))assertJSON(v,path+'.'+k);return;}
  throw Error('Non-JSON Action output at '+path);
}
export function validateOutput(schema,value,path='output'){
  if(path==='output')assertJSON(value,path);
  if(![].concat(schema.type).some(t=>matches(t,value)))throw Error('Action output type mismatch at '+path);
  if(own(schema,'const')&&!equal(schema.const,value)||schema.enum&&!schema.enum.some(v=>equal(v,value)))throw Error('Action output value mismatch at '+path);
  if(object(value)){
    for(const k of schema.required??[])if(!own(value,k))throw Error('Missing Action output field '+path+'.'+k);
    for(const [k,v] of Object.entries(value)){
      if(own(schema.properties??{},k))validateOutput(schema.properties[k],v,path+'.'+k);
      else if(schema.additionalProperties===false)throw Error('Unexpected Action output field '+path+'.'+k);
    }
  }
  if(Array.isArray(value)&&schema.items)value.forEach((v,i)=>validateOutput(schema.items,v,path+'['+i+']'));
}
export function healagentCommand(value){
  if(value===undefined||value===null||value==='')return null;
  let argv=value;
  if(typeof value==='string'){
    const trimmed=value.trim();
    if(!trimmed)return null;
    argv=/^[\[{]/.test(trimmed)?JSON.parse(trimmed):{template:trimmed};
  }
  if(argv&&typeof argv==='object'&&!Array.isArray(argv))return templateConfig(argv);
  if(!Array.isArray(argv)||!argv.length||argv.length>64||argv.some(s=>typeof s!=='string'||!s.length||s.length>8192||s.includes('\0')))
    throw Error('HealAgent command must be a nonempty JSON argv array');
  return argv;
}
