import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
const exec=promisify(execFile);
const root=fileURLToPath(new URL('../../',import.meta.url));
async function fixture(t){
 const home=await fs.mkdtemp('/tmp/wh-engine-unit-');
 t.after(()=>fs.rm(home,{recursive:true,force:true}));
 const config=path.join(home,'.config/webhelm'),runtime=path.join(config,'runtime');
 await fs.mkdir(runtime,{recursive:true,mode:0o700});
 const env={...process.env,HOME:home};
 for(const k of Object.keys(env))if(k.startsWith('WEBHELM_')||k==='BU_CDP_URL')delete env[k];
 const run=code=>exec(process.execPath,['--input-type=module','-e',code],{env,cwd:root,timeout:15000});
 return {config,runtime,run};
}
test('selection defaults to Node, rejects wrong engine and incomplete Rust receipt',async t=>{
 const {config,run}=await fixture(t);
 const base="import {selection,matches} from './runtime/engine-selection.mjs';";
 assert.equal(JSON.parse((await run(base+'console.log(JSON.stringify(selection()))')).stdout).engine,'node');
 assert.equal((await run(base+"console.log(matches(selection(),{ok:true,implementation:'rust-production'}))")).stdout.trim(),'false');
 const file=path.join(config,'engine-selection.json');
 await fs.writeFile(file,JSON.stringify({schema:1,engine:'rust',release:'/nonexistent'}),{mode:0o600});
 await assert.rejects(run(base+'console.log(selection())'),/Invalid Rust engine selection/);
});
test('unresolved engine journal and Rust ownership receipt prevent automatic daemon launch',async t=>{
 const {config,runtime,run}=await fixture(t);
 const code="import {ensureDaemon} from './runtime/core/ipc/client.mjs';await ensureDaemon()";
 const journal=path.join(config,'engine-switch.lock');
 await fs.writeFile(journal,'{}',{mode:0o600});
 await assert.rejects(run(code),/Engine switch is in progress or unresolved/);
 await fs.unlink(journal);
 await fs.writeFile(path.join(runtime,'running-generation.json'),'{}',{mode:0o600});
 await assert.rejects(run(code),/Unresolved Rust owner receipt/);
 await fs.unlink(path.join(runtime,'running-generation.json'));
 await fs.writeFile(path.join(runtime,'crash-recovery.json'),'{}',{mode:0o600});
 await assert.rejects(run(code),/Unresolved Rust owner receipt/);
 await assert.rejects(fs.lstat(path.join(runtime,'session-node.lock')),e=>e.code==='ENOENT');
});
test('selected Rust bundle with missing files fails closed without Node fallback',async t=>{
 const {config,runtime,run}=await fixture(t);
 const file=path.join(config,'engine-selection.json');
 await fs.writeFile(file,JSON.stringify({schema:1,engine:'rust',version:'2.0.0',release:path.join(config,'missing'),sha256:'a'.repeat(64)}),{mode:0o600});
 await assert.rejects(run("import {ensureDaemon} from './runtime/core/ipc/client.mjs';await ensureDaemon()"),/ENOENT/);
 await assert.rejects(fs.lstat(path.join(runtime,'session-node.lock')),e=>e.code==='ENOENT');
 await assert.rejects(fs.lstat(path.join(config,'engine-switch.lock')),e=>e.code==='ENOENT');
});

test('selected Rust refuses a live recorded process or pending recovery without stranding a new journal',async t=>{
 const {config,runtime,run}=await fixture(t);
 const selectionFile=path.join(config,'engine-selection.json');
 await fs.writeFile(selectionFile,JSON.stringify({schema:1,engine:'rust',version:'3.0.0',release:'/nonexistent',sha256:'a'.repeat(64)}),{mode:0o600});
 const receipt=path.join(runtime,'running-generation.json');
 await fs.writeFile(receipt,JSON.stringify({schema:1,mode:'managed',pid:process.pid,supervisor_pid:process.pid,chrome:{pid:process.pid}}),{mode:0o600});
 const code="import {ensureDaemon} from './runtime/core/ipc/client.mjs';await ensureDaemon()";
 await assert.rejects(run(code),/previous process is live or invalid/);
 await assert.rejects(fs.lstat(path.join(config,'engine-switch.lock')),e=>e.code==='ENOENT');
 await fs.unlink(receipt);
 await fs.writeFile(path.join(runtime,'abandoned-recovery.json'),'{}',{mode:0o600});
 await assert.rejects(run(code),/Unresolved Rust owner receipt/);
 await assert.rejects(fs.lstat(path.join(config,'engine-switch.lock')),e=>e.code==='ENOENT');
});


test('Runtime and Extension have independent persistent release identities',async t=>{
 const {config,run}=await fixture(t);
 const base="import {selection,extensionSelection,updateExtension} from './runtime/engine-selection.mjs';";
 const prev={schema:1,engine:'rust',release:'/example/old',version:'3.0.7',sha256:'a'.repeat(64)};
 const next={schema:1,engine:'rust',release:'/example/new',version:'3.0.8',sha256:'b'.repeat(64)};
 await fs.writeFile(path.join(config,'engine-selection.json'),JSON.stringify(next),{mode:0o600});
 assert.equal(JSON.parse((await run(base+'console.log(JSON.stringify(extensionSelection()))')).stdout).release,next.release);
 await fs.writeFile(path.join(config,'extension-selection.json'),JSON.stringify(prev),{mode:0o600});
 assert.equal(JSON.parse((await run(base+'console.log(JSON.stringify(extensionSelection()))')).stdout).release,prev.release);
 await assert.rejects(run(base+'await updateExtension(selection(),{request:null,nodeEntry:null})'),/Explicit Extension update approval required/);
});
