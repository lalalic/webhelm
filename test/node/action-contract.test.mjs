import test from 'node:test';
import assert from 'node:assert/strict';
import {validateConfig,resolveAction,contractFor} from '../../runtime/platforms.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('action-local fields validate all Actions without imposing publishing fields on read-only Actions',()=>{
 const manifest={platform:'fixture',fields:{title:{type:'string',required:true,max_chars:20}},media:{images:{max_count:2}},actions:{
   post:{path:'actions/post.mjs',fields:{title:{type:'string',required:true,max_chars:30}},media:{images:{max_count:3}}},
   search:{path:'actions/search.mjs',fields:{query:{type:'string',required:true,max_chars:5},limit:{type:'integer',minimum:1,maximum:10},mode:{type:'enum',values:['top','latest']},exact:{type:'boolean',strict:true}}},
   inspect:'actions/inspect.mjs'
 }};
 assert.doesNotThrow(()=>validateConfig('fixture','inspect',{},manifest));
 assert.doesNotThrow(()=>validateConfig('fixture','search',{query:'a',limit:2,mode:'top',exact:true,idempotency_key:'queue'},manifest));
 assert.throws(()=>validateConfig('fixture','search',{},manifest),/missing required field query/);
 assert.throws(()=>validateConfig('fixture','search',{query:'abcdef'},manifest),/query too long/);
 assert.throws(()=>validateConfig('fixture','search',{query:'a',limit:11},manifest),/limit must be an integer/);
 assert.throws(()=>validateConfig('fixture','search',{query:'a',mode:'wrong'},manifest),/mode must be one of/);
 assert.throws(()=>validateConfig('fixture','search',{query:'a',exact:'true'},manifest),/exact must be a boolean/);
 assert.doesNotThrow(()=>validateConfig('fixture','post',{title:'x'.repeat(30),images:[1,2,3]},manifest));
 assert.throws(()=>validateConfig('fixture','post',{title:'x',images:[1,2,3,4]},manifest),/images exceeds/);
 assert.throws(()=>validateConfig('fixture','post',{title:'x'.repeat(21)}, {...manifest,actions:{post:'actions/post.mjs'}}),/title too long/);
 assert.throws(()=>validateConfig('fixture','inspect',[],manifest),/JSON object/);
});
test('metadata and validation use the selected local override, not downloaded Action contract',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wh-contract-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const local=path.join(dir,'local'),registry=path.join(dir,'registry');
 const create=(base,field)=>{
  const root=path.join(base,'fixture');
  fs.mkdirSync(path.join(root,'actions'),{recursive:true});
  fs.writeFileSync(path.join(root,'actions/run.mjs'),'export default async()=>true');
  fs.writeFileSync(path.join(root,'manifest.yaml'),`platform: fixture\nactions:\n  inspect:\n    path: actions/run.mjs\n    fields:\n      ${field}:\n        type: string\n        required: true\n`);
 };
 create(local,'local_input');
 create(path.join(registry,'pack','current','platforms'),'official_input');
 const resolved=resolveAction('fixture','inspect',{root:local,registry});
 assert.equal(resolved.source,'Override');
 assert.doesNotThrow(()=>validateConfig('fixture','inspect',{local_input:'ok'},resolved.manifest));
 assert.throws(()=>validateConfig('fixture','inspect',{official_input:'ok'},resolved.manifest),/missing required field local_input/);
});

test('optional Action responsibility is selected and validated without changing legacy contracts',()=>{
 const responsibility={objective:'Complete the exact connector',instructions:'Verify readiness',constraints:'Preserve unrelated settings'};
 const manifest={platform:'fixture',actions:{setup:{path:'actions/setup.mjs',responsibility},read:'actions/read.mjs'}};
 assert.deepEqual(contractFor(manifest,'setup').responsibility,responsibility);
 assert.equal(Object.hasOwn(contractFor(manifest,'read'),'responsibility'),false);
 for(const invalid of [null,[],{},'all allowed',{objective:' '},{objective:'x',permission:true},{objective:'x',constraints:[]},{objective:'x',instructions:'x'.repeat(8193)}])
   assert.throws(()=>contractFor({platform:'fixture',actions:{setup:{responsibility:invalid}}},'setup'),/Invalid Action responsibility/);
});
