import {validateOutput,validateOutputSchema} from '../action-output.mjs';

const empty={type:'object',properties:{},additionalProperties:false};
const maxBytes=64_000;
const json=value=>{
  const copy=structuredClone(value);
  // Validate JSON before serialization, including values from the Session VM.
  validateOutput({type:['object','array','string','number','boolean','null']},copy);
  if(Buffer.byteLength(JSON.stringify(copy))>maxBytes)throw Error('Action Helper JSON exceeds limit');
  return copy;
};

// Exports are selected by the original Action module, never by the Agent.
export function actionHelperRegistry(definitions){
  if(definitions===undefined)return null;
  if(!definitions||typeof definitions!=='object'||Array.isArray(definitions))throw Error('Invalid actionHelpers export');
  const entries=Object.entries(definitions);
  if(entries.length>64)throw Error('Too many Action Helpers');
  const implementations=new Map(),metadata=[];
  for(const [name,definition] of entries){
    if(!/^[a-z][a-z0-9_]{0,63}$/.test(name)||!definition||typeof definition.execute!=='function'||
       typeof definition.description!=='string'||!definition.description.trim()||definition.description.length>2000||
       !['read','write'].includes(definition.effect))throw Error('Invalid Action Helper: '+name);
    const inputSchema=json(definition.inputSchema??empty),outputSchema=json(definition.outputSchema);
    if(inputSchema.type!=='object')throw Error('Action Helper input must be an object: '+name);
    validateOutputSchema(inputSchema,'inputSchema');
    validateOutputSchema(outputSchema,'outputSchema');
    const contract={name,description:definition.description,effect:definition.effect,inputSchema,outputSchema};
    metadata.push(contract);
    implementations.set(name,{contract,execute:definition.execute});
  }
  json(metadata);
  return Object.freeze({
    tools:()=>structuredClone(metadata),
    bind(context,isActive=()=>true,onReceipt=()=>{},onBegin=()=>{}){
      let running=false;
      return Object.freeze({
        tools:()=>{if(!isActive())throw Error('Action Helper lease expired');return structuredClone(metadata);},
        async invoke(name,input={}){
          if(!isActive())throw Error('Action Helper lease expired');
          const selected=implementations.get(name);
          if(!selected)throw Error('Unknown Action Helper: '+String(name));
          if(running)throw Error('Await the previous Action Helper before invoking another');
          const args=json(input);
          validateOutput(selected.contract.inputSchema,args);
          running=true;
          try{
            onBegin(name);
            const result=await selected.execute({...context,config:structuredClone(context.config)},args);
            if(!isActive())throw Error('Action Helper lease expired; reconcile any effects');
            const receipt=json(result);
            validateOutput(selected.contract.outputSchema,receipt);
            onReceipt(name,structuredClone(receipt));
            return receipt;
          }finally{running=false;}
        },
      });
    },
  });
}
