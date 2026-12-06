// Compile a local TS platform into the normal executable JS platform format.
// Never write into the source or overwrite an installed platform.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {parse,stringify} from 'yaml';
import {compileActionContracts} from './contract-compiler.mjs';
export async function buildLocalPlatform({source,target,ts,build}){
 source=await fs.realpath(source);target=path.resolve(target);
 if(target===source||target.startsWith(source+path.sep)||source.startsWith(target+path.sep))throw Error('Use a separate build output directory');
 const manifest=parse(await fs.readFile(path.join(source,'manifest.yaml'),'utf8'),{uniqueKeys:true});
 if(!/^[a-z0-9][a-z0-9-]*$/.test(manifest?.platform)||!manifest.actions)throw Error('Invalid Local platform manifest');
 const entries=[];
 for(const [name,entry] of Object.entries(manifest.actions)){
  if(!/^[a-z0-9][a-z0-9_-]*$/.test(name)||!entry||typeof entry!=='object'||!/^actions\/[\w-]+\.mts$/.test(entry.path)||entry.output!==undefined)throw Error('Expected a TypeScript Action with generated output: '+name);
  const file=await fs.realpath(path.join(source,entry.path));
  if(!file.startsWith(source+path.sep))throw Error('Action source outside platform');
  entries.push({key:name,file});
 }
 const contracts=compileActionContracts(ts,entries);
 // Build in a fresh sibling directory, then activate only a complete output.
 const parent=path.dirname(target);await fs.mkdir(parent,{recursive:true});
 const stage=await fs.mkdtemp(path.join(parent,'.webhelm-local-'));
 try{
  await fs.mkdir(path.join(stage,'actions'));
  for(const {key,file} of entries){
   const entry=manifest.actions[key],rel=entry.path.replace(/\.mts$/,'.mjs');
   await build({entryPoints:[file],outfile:path.join(stage,rel),bundle:true,platform:'node',format:'esm',target:'node22',sourcemap:false
    });
   entry.path=rel;entry.output=contracts.get(key);
  }
  await fs.writeFile(path.join(stage,'manifest.yaml'),stringify(manifest));
  // mkdir with no recursive flag refuses even an existing empty output.
  await fs.mkdir(target);
  try{await fs.rename(stage,target)}catch(error){await fs.rmdir(target);throw error}
 }finally{await fs.rm(stage,{recursive:true,force:true})}
 return {platform:manifest.platform,actions:entries.length,path:target};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const [source,target]=process.argv.slice(2);
 if(!source||!target)throw Error('Usage: node build-local.mjs SOURCE_DIRECTORY NEW_OUTPUT_DIRECTORY');
 const require=createRequire(path.resolve('package.json'));
 console.log(JSON.stringify(await buildLocalPlatform({source,target,ts:require('typescript'),build:require('esbuild').build})));
}
