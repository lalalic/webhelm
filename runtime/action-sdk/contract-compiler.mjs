// Build-time only: the caller supplies TypeScript; deployed Runtime does not
// depend on the compiler. Output is the existing Runtime JSON Schema subset.
import {validateOutputSchema} from '../action-output.mjs';
const jsonTypes=['null','boolean','number','string','array','object'];
const open=()=>({type:[...jsonTypes]});
export function compileActionContracts(ts,entries){
 const options={module:ts.ModuleKind.NodeNext,target:ts.ScriptTarget.ES2022,
   allowImportingTsExtensions:true,allowJs:true,checkJs:false,noEmit:true,
   skipLibCheck:true,strictNullChecks:true,noImplicitAny:false};
 const program=ts.createProgram(entries.map(e=>e.file),options),checker=program.getTypeChecker();
 const diagnostics=ts.getPreEmitDiagnostics(program);
 if(diagnostics.length)throw Error(ts.formatDiagnosticsWithColorAndContext(diagnostics,{
   getCurrentDirectory:()=>process.cwd(),getCanonicalFileName:f=>f,getNewLine:()=> '\n'}));
 const F=ts.TypeFlags;
 const is=(t,f)=>Boolean(t.flags&f);
 const alternatives=t=>t.isUnion()?t.types.flatMap(alternatives):[t];
 const absent=t=>is(t,F.Undefined|F.Void|F.Never);
 const dynamic=t=>is(t,F.Any|F.Unknown)||t.aliasSymbol?.name==='Json';
 const result=new Map();
 function shape(types,at,depth=0){
  if(types.some(dynamic))return open();
  types=types.flatMap(alternatives).filter(t=>!absent(t));
  if(!types.length)return open(); // e.g. an empty array; no element evidence
  if(types.some(dynamic)||depth>12)return open();
  const kinds=new Set(),literals=[],objects=[],arrays=[];
  let allLiterals=true;
  for(const t of types){
   if(is(t,F.Null)){kinds.add('null');literals.push(null)}
   else if(is(t,F.StringLiteral)){kinds.add('string');literals.push(t.value)}
   else if(is(t,F.NumberLiteral)){kinds.add('number');literals.push(t.value)}
   else if(is(t,F.BooleanLiteral)){kinds.add('boolean');literals.push(t.intrinsicName==='true')}
   else if(is(t,F.StringLike)){kinds.add('string');allLiterals=false}
   else if(is(t,F.NumberLike)){kinds.add('number');allLiterals=false}
   else if(is(t,F.BooleanLike)){kinds.add('boolean');allLiterals=false}
   else if(checker.isArrayType(t)||checker.isTupleType(t)){
    kinds.add('array');arrays.push(t);allLiterals=false;
   }else if(is(t,F.Object)){
    if(checker.getSignaturesOfType(t,ts.SignatureKind.Call).length)throw Error('Non-JSON function return property');
    kinds.add('object');objects.push(t);allLiterals=false;
   }else throw Error('Unsupported TypeScript output type: '+checker.typeToString(t));
  }
  const schema={type:kinds.size===1?[...kinds][0]:[...kinds]};
  if(allLiterals&&literals.length&&!(kinds.size===1&&kinds.has('boolean')&&literals.length===2)&&!(kinds.size===1&&kinds.has('null')))schema.enum=[...new Set(literals)];
  // The Runtime's simple subset supports type unions and common object
  // fields. For alternative object variants, require only common fields.
  if(objects.length){
   const props=new Map();
   for(const t of objects){
    for(const p of checker.getPropertiesOfType(t)){
     const type=checker.getTypeOfSymbolAtLocation(p,p.valueDeclaration??p.declarations?.[0]??at);
     const a=props.get(p.name)??{types:[],required:0};
     a.types.push(type);
     if(!(p.flags&ts.SymbolFlags.Optional)&&!is(type,F.Any|F.Unknown)&&!alternatives(type).some(x=>is(x,F.Undefined|F.Void)))a.required++;
     props.set(p.name,a);
    }
   }
   schema.properties=Object.fromEntries([...props].filter(([,v])=>v.types.flatMap(alternatives).some(t=>!absent(t))).map(([name,v])=>[name,shape(v.types,at,depth+1)]));
   schema.required=[...props].filter(([name,v])=>v.required===objects.length&&Object.hasOwn(schema.properties,name)).map(([name])=>name);
   // Existing Actions may spread additional browser-derived evidence.
   schema.additionalProperties=true;
  }
  if(arrays.length){
   const items=arrays.flatMap(t=>checker.isTupleType(t)?checker.getTypeArguments(t):[checker.getIndexTypeOfType(t,ts.IndexKind.Number)]).filter(Boolean);
   schema.items=shape(items,at,depth+1);
  }
  return schema;
 }
 for(const {key,file} of entries){
  const sf=program.getSourceFile(file);
  if(!sf)throw Error('Missing Action source '+key);
  const exports=checker.getExportsOfModule(checker.getSymbolAtLocation(sf));
  const sym=exports.find(s=>s.name==='run')??exports.find(s=>s.name==='default');
  if(!sym)throw Error('Missing Action function '+key);
  const calls=checker.getTypeOfSymbolAtLocation(sym,sf).getCallSignatures();
  if(calls.length!==1)throw Error('Action must export one callable entry: '+key);
  const output=checker.getAwaitedType(checker.getReturnTypeOfSignature(calls[0]));
  if(!output||alternatives(output).some(t=>dynamic(t)||is(t,F.Undefined|F.Void|F.Never)))throw Error('Action needs a concrete JSON return type: '+key);
  const schema=shape([output],sf);
  if(schema.type==='object'&&!Object.keys(schema.properties??{}).length)throw Error('Action needs named output fields: '+key);
  validateOutputSchema(schema,key);
  result.set(key,schema);
 }
 return result;
}
