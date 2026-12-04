// Reserve the control namespace and JS protocol names. No site can
// override discovery or turn the namespace into a thenable.
const reservedNames=new Set(['tools','then','constructor','prototype','toString','toJSON','valueOf','inspect','hasOwnProperty','isPrototypeOf','propertyIsEnumerable','toLocaleString']);
const isCallableToolName=name=>typeof name==='string'&&name.length>0&&name.length<=200&&
  !name.startsWith('__')&&!reservedNames.has(name);

export function createWebMCPNamespace({list,read}){
  const controls=Object.create(null);
  Object.defineProperty(controls,'tools',{value:(options={})=>list(options),enumerable:true});
  Object.freeze(controls);
  return new Proxy(controls,{
    get(target,name,receiver){
      if(Reflect.has(target,name))return Reflect.get(target,name,receiver);
      if(!isCallableToolName(name))return undefined;
      return (input={},options={})=>read(name,input,options);
    }
  });
}
