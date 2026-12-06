import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {isDeepStrictEqual} from 'node:util';
import {withEngine} from './harness.mjs';
import {scenarios} from './scenarios.mjs';
const args=process.argv.slice(2);
const arg=name=>args[args.indexOf(name)+1];
const has=name=>args.includes(name);
if(!has('--rust-repo')||!has('--node-repo')||!has('--rust-bin')){
 console.error('Usage: node test/interop/runtime-contract/run.mjs --rust-repo DIR --rust-bin FILE --node-repo DIR [--report FILE]');
 process.exit(2);
}
const rustRepo=fs.realpathSync(arg('--rust-repo')),nodeRepo=fs.realpathSync(arg('--node-repo')),rustBin=fs.realpathSync(arg('--rust-bin'));
const chrome=process.env.WEBHELM_TEST_CHROME||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const fixture=path.join(rustRepo,'crates/core/tests/fixtures/policy-platforms');
assert.ok(fs.existsSync(fixture),'Missing shared fixture');
const results={};
for(const [engine,repo] of [['rust',rustRepo],['node',nodeRepo]]){
 console.log('Testing '+engine+' with disposable Chrome');
 try{results[engine]=await withEngine({engine,repo,rustBin,chrome,fixture},scenarios);}
 catch(error){results[engine]=[{name:'harness.startup-or-cleanup',pass:false,error:error.message}];}
 for(const r of results[engine])console.log(engine+' '+r.name+' '+(r.pass?'PASS':'FAIL '+r.error));
}
const names=[...new Set([...results.rust,...results.node].map(r=>r.name))];
const comparisons=names.map(name=>{
 const r=results.rust.find(x=>x.name===name),n=results.node.find(x=>x.name===name);
 const equal=r?.pass&&n?.pass&&isDeepStrictEqual(r.observation,n.observation);
 return {name,equal:!!equal,...(!equal?{rust:r??null,node:n??null}: {})};
});
const revision=repo=>execFileSync('git',['-C',repo,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
const report={revisions:{rust:revision(rustRepo),node:revision(nodeRepo)},results,comparisons,
 passed:comparisons.filter(x=>x.equal).length,total:comparisons.length};
console.log(JSON.stringify(report,null,2));
if(has('--report'))fs.writeFileSync(arg('--report'),JSON.stringify(report,null,2)+'\n');
if(!report.total||report.passed!==report.total)process.exitCode=1;
