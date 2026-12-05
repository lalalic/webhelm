// Owned disposable workspace, no external sends or user-thread mutations.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {request} from '../runtime/core/ipc/client.mjs';

assert.equal(process.env.WEBHELM_RUST_ONLY,'1');
assert.equal(process.env.WEBHELM_MVP_ALLOW_SEND,'0');
assert.equal((await request({op:'ping'})).implementation,'rust-development');
const call=(op,args={})=>request({op,...args});
const workspace='Rust Popup '+randomUUID().slice(0,8);
const sessions=new Set();
let created=false;
const proof={pass:false,workspace};
const openUrl='data:text/html,'+encodeURIComponent('<title>Popup fixture</title><button id="open" onclick="window.open(\'about:blank\',\'_blank\')">Open</button>');
async function start(){
 const s=await call('start',{workspace,url:openUrl});
 sessions.add(s.session_id);return s;
}
async function exec(s,code){
 const result=await call('exec',{session_id:s.session_id,code});
 assert.equal(result.ok,true,JSON.stringify(result));return result.value;
}
async function stop(s){
 const r=await call('stop',{session_id:s.session_id});
 assert.equal(r.returned_to_idle,true);sessions.delete(s.session_id);return r;
}
async function popup(s){
 for(let i=0;i<20;i++){
  const tabs=await exec(s,'await list_tabs()');
  const child=tabs.find(t=>t.openerId===s.target_id);
  if(child)return child.targetId;
  await new Promise(r=>setTimeout(r,100));
 }
 throw Error('Owned Popup did not appear');
}
try{
 await call('workspace-create',{name:workspace,pool_size:4,show_in_menu:false});created=true;
 const a=await start(),b=await start();
 await exec(a,"await wait_for_load();\nawait click('#open')");
 const child=await popup(a);
 assert.ok(!(await exec(b,'await list_tabs()')).some(t=>t.targetId===child));
 await assert.rejects(call('exec',{session_id:b.session_id,code:'await switch_tab('+JSON.stringify(child)+')'}),/Target outside active Session/);
 assert.equal(await exec(a,'await switch_tab('+JSON.stringify(child)+')'),child);
 await exec(a,`await js("document.title='Popup owned';true")`);
 assert.equal(await exec(a,'await title()'),'Popup owned');
 await exec(b,"await wait_for_load();\nawait click('#open')");
 const closedA=await stop(a);
 assert.equal(closedA.closed_tabs,1);assert.equal(closedA.returned_tabs,1);
 const bChild=await popup(b);
 assert.notEqual(bChild,child);
 const closedB=await stop(b);
 assert.equal(closedB.closed_tabs,1);assert.equal(closedB.returned_tabs,1);
 const state=await call('capacity',{workspace});
 assert.equal(state.leased,0);
 proof.pass=true;proof.a=closedA;proof.b=closedB;proof.cross_session_denied=true;proof.leased=state.leased;
}finally{
 for(const session_id of sessions)await call('stop',{session_id});
 if(created)assert.equal((await call('workspace-delete',{name:workspace})).deleted,true);
 await writeFile(join(process.env.WEBHELM_MVP_EVIDENCE_DIR,'popup-live.json'),JSON.stringify(proof,null,2),{mode:0o600});
 console.log(JSON.stringify(proof));
}
