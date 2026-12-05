import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readFileSync} from 'node:fs';
import {cliHelp} from '../../runtime/cli-help.mjs';

const cli=fileURLToPath(new URL('../../runtime/cli.mjs',import.meta.url));
const run=(args,env={})=>spawnSync(process.execPath,[cli,...args],{
  encoding:'utf8',timeout:12000,env:{...process.env,...env}
});

test('--force upgrades bypass readiness policy but not a verified release',()=>{
 const source=run(['upgrade','--force'],{WEBHELM_SOURCE_MODE:'1'});
 assert.equal(source.status,0,source.stderr);
 assert.equal(JSON.parse(source.stdout).status,'source_checkout');

 const bad=run(['engine','switch','rust','/definitely/missing/release','0'.repeat(64),'--force']);
 assert.notEqual(bad.status,0,'Missing signed release must be rejected');
 assert.doesNotMatch(bad.stderr,/requires --confirm|engine switch rust RELEASE/);
 assert.match(bad.stderr,/ENOENT|no such file|release|manifest/i);

 const invalid=run(['upgrade','--force','--unrecognized'],{WEBHELM_SOURCE_MODE:'1'});
 assert.notEqual(invalid.status,0);
 assert.match(invalid.stderr,/supports only --force/);
});

test('native help and Node help document the same force behavior',()=>{
 const native=JSON.parse(readFileSync(fileURLToPath(new URL('../../crates/core/src/bin/cli/help.json',import.meta.url)),'utf8'));
 for(const key of ['engine','upgrade','']){
  assert.equal(cliHelp([key]),native[key],key);
 }
 assert.match(native['upgrade'],/may stop Sessions|navigate Tabs/);
 assert.match(native['engine'],/Session\/Queue readiness/);
 assert.match(native['engine'],/never reload the Extension/i);
});
