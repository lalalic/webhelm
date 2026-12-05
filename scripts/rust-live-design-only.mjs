// No ChatGPT sends: reuse a known successful acceptance-test thread.
import assert from 'node:assert/strict';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {request} from '../runtime/core/ipc/client.mjs';
assert.equal(process.env.WEBHELM_RUST_ONLY,'1');
assert.equal(process.env.WEBHELM_MVP_ALLOW_SEND,'0');
assert.equal((await request({op:'ping'})).implementation,'rust-development');
const previous=JSON.parse(await readFile(process.env.WEBHELM_DESIGN_EVIDENCE,'utf8'));
assert.equal(previous.pass,true);
assert.match(previous.thread_url,/^https:\/\/chatgpt\.com\/c\/[a-zA-Z0-9-]+$/);
const evidence=process.env.WEBHELM_MVP_EVIDENCE_DIR;
const root=join(process.env.WEBHELM_RUNTIME_DIR,'design-fixture');
await mkdir(root,{mode:0o700});
const file=join(root,'index.html');
await writeFile(file,'<title>Rust Live Relative JS</title>');
const call=(op,fields={})=>request({op,...fields});
const s=await call('start-local-file',{file});
const result={thread_url:previous.thread_url,pass:false};
try{
 result.receipt=await call('live-test-design-probe',{session_id:s.session_id,thread_url:previous.thread_url});
 assert.equal(result.receipt.split?.active,true);
 result.pass=true;
} catch(e){result.error=e.message;throw e;}
finally{
 const remaining=(await call('list')).sessions.some(x=>x.session_id===s.session_id);
 if(remaining)assert.equal((await call('stop',{session_id:s.session_id})).returned_to_idle,true);
 await writeFile(join(evidence,'design-retest.json'),JSON.stringify(result,null,2),{mode:0o600});
 console.log(JSON.stringify({design_retest:result}));
}
