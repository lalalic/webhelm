import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync,execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const cli=fileURLToPath(new URL('../../runtime/cli.mjs',import.meta.url));
const dir=mkdtempSync(path.join(os.tmpdir(),'webhelm-cli-actions-'));
const platformDir=path.join(dir,'platforms');
const run=(...args)=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8',timeout:10000,env:{...process.env,WEBHELM_ACTIONS_HOME:dir,WEBHELM_PLATFORM_DIR:platformDir}});
for(const platform of ['z','chatgpt']){
  const site=path.join(platformDir,platform);mkdirSync(path.join(site,'actions'),{recursive:true});
  const action=platform==='z'?'new-turn':'new-turn';
  writeFileSync(path.join(site,'manifest.yaml'),`platform: ${platform}\nactions:\n  ${action}: "actions/_new_turn.mjs"\n`);
  writeFileSync(path.join(site,'actions/_new_turn.mjs'),'export default async function run() { return true; }\n');
  if (platform==='chatgpt') {
    mkdirSync(path.join(site,'queues'),{recursive:true});
    writeFileSync(path.join(site,'actions/_validate_new_turn_ready.mjs'),'export async function run() { return true; }\n');
    writeFileSync(path.join(site,'manifest.yaml'),`platform: chatgpt\nactions:\n  new-turn: actions/_new_turn.mjs\n  validate-new-turn-ready: actions/_validate_new_turn_ready.mjs\n`);
    writeFileSync(path.join(site,'queues/new-turn.mjs'),`export default {action:'new-turn',validate:'validate-new-turn-ready',group:x=>x.thread_id,title:x=>x.message||'Message'};\n`);
  }
}
execFileSync('git',['init','-b','main'],{cwd:dir,stdio:'ignore'});
execFileSync('git',['add','.'],{cwd:dir,stdio:'ignore'});
execFileSync('git',['-c','user.name=Test','-c','user.email=test@invalid.local','commit','-m','test fixture'],{cwd:dir,stdio:'ignore'});
after(()=>rmSync(dir,{recursive:true,force:true}));

test('independent local action repo is discoverable without bundled platform copies',()=>{
  const result=run('platform','list');assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),['chatgpt','z']);
});

test('platform profile and JS source preserve CLI compatibility',()=>{
  const profile=run('platform','profile','z');assert.equal(profile.status,0,profile.stderr);
  assert.equal(JSON.parse(profile.stdout).platform,'z');
  const source=run('platform','source','z','new-turn');assert.equal(source.status,0,source.stderr);
  assert.match(source.stdout,/export default async function/);
});

test('retired --mode flag is rejected locally without queue IPC or browser dispatch',()=>{
  const result=run('platform','run','chatgpt','new-turn','--mode','async');
  assert.equal(result.status,1);
  assert.match(result.stderr,/--mode has been removed/);
});

test('setup/sync/publish commands are visible',()=>{
  const result=run('--help');assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/webhelm setup/);
  assert.match(result.stdout,/webhelm platform sync/);
  assert.match(result.stdout,/webhelm platform publish/);
  assert.match(result.stdout,/webhelm capacity/);
});

test('queue management remains internal and cannot be invoked through the CLI',()=>{
  const help=run('--help');
  assert.equal(help.status,0,help.stderr);
  assert.doesNotMatch(help.stdout,/webhelm queue/);
  for(const args of [['queue','list'],['queue','cancel','test-id'],['help','queue']]){
    const result=run(...args);
    assert.equal(result.status,1,args.join(' '));
    assert.match(result.stderr,/unknown (command|help topic):/);
  }
});

test('CLI explicitly rejects --workspace and does not expose Workspace provisioning commands',()=>{
  const help=run('--help');
  assert.doesNotMatch(help.stdout,/--workspace/);
  for(const args of [
    ['session','start','--workspace','VlogMusic'],
    ['session','start','--workspace=Neo'],
    ['capacity','--workspace','Neo'],
    ['session','stop','--workspace','Neo'],
  ]){
    const result=run(...args);
    assert.equal(result.status,1,args.join(' '));
    assert.match(result.stderr,/CLI is restricted to the WebHelm workspace/);
  }
  const forbidden=run('workspace','create','VlogMusic');
  assert.equal(forbidden.status,1);
  assert.match(forbidden.stderr,/unknown command:/);
});

test('retired migrate CLI is unavailable and absent from help',()=>{
  const help=run('--help');
  assert.equal(help.status,0,help.stderr);
  assert.doesNotMatch(help.stdout,/webhelm migrate/);
  for(const args of [['migrate'],['help','migrate'],['migrate','--help']]){
    const result=run(...args);
    assert.equal(result.status,1,args.join(' '));
    assert.match(result.stderr,/unknown (command|help topic):/);
  }
});

test('every supported CLI command has detailed side-effect-free help',()=>{
  const topics = [
    'help','setup','status','ensure','capacity','session','session start',
    'session list','chatgpt identify','session tools','session snapshot','session exec','session heartbeat','session stop','platform',
    'platform list','platform profile','platform source','platform run',
    'platform sync','platform publish',
  ];
  for(const topic of topics){
    const parts=topic.split(' ');
    const direct=run(...parts,'--help');
    assert.equal(direct.status,0,`${topic}: ${direct.stderr}`);
    assert.match(direct.stdout,new RegExp(`webhelm ${topic.replaceAll(' ','\\s+')}`));
    assert.match(direct.stdout,/Usage:/);
    assert.ok(direct.stdout.length>120,`${topic} help was incomplete`);
    const indirect=run('help',...parts);
    assert.equal(indirect.status,0,`${topic}: ${indirect.stderr}`);
    assert.equal(direct.stdout,indirect.stdout,`${topic}: help variants differ`);
  }
  for(const args of [[],['--help'],['help'],['session'],['platform'],
                      ['session','help','start'],['help','--help'],['help','session','start','--help'],['platform','run','z','new-turn','--help']]){
    const response=run(...args);
    assert.equal(response.status,0,`${args.join(' ')}: ${response.stderr}`);
    assert.match(response.stdout,/Usage:/);
  }
});

test('help avoids setup, network and executing Actions even without a checkout',()=>{
  const empty=path.join(dir,'not-initialized');
  const probes=[['setup','--help'],['session','stop','--all','--help'],
                ['session','exec','UNKNOWN','--help'],['platform','sync','--help'],
                ['platform','publish','--help'],['platform','run','z','new-turn','--help']];
  for(const args of probes){
    const response=spawnSync(process.execPath,[cli,...args],{
      encoding:'utf8',timeout:10000,env:{...process.env,WEBHELM_ACTIONS_HOME:empty,WEBHELM_PLATFORM_DIR:path.join(empty,'platforms')},
    });
    assert.equal(response.status,0,`${args.join(' ')}: ${response.stderr}`);
    assert.match(response.stdout,/Usage:/);
  }
  assert.equal(existsSync(empty),false);
});

test('Demo user Tab control is available ONLY under webhelm demo, not as a general Session API',()=>{
  const doc=run('demo','--help');
  assert.equal(doc.status,0,doc.stderr);
  assert.match(doc.stdout,/user_tab status/);
  assert.match(doc.stdout,/user_tab verify --url/);
  assert.match(doc.stdout,/user_tab select --url/);
  assert.match(doc.stdout,/user_tab prepare --url/);
  assert.match(doc.stdout,/user_tab release --tab-id/);
  for(const params of [
    ['demo','user_tab'],['demo','user_tab','select'],
    ['demo','user_tab','verify'],['demo','user_tab','status','--url','https://example.com'],
    ['demo','user_tab','select','--url'],['demo','user_tab','verify','--url','--other'],
  ]){
    const result=run(...params);
    assert.equal(result.status,1,params.join(' '));
    assert.match(result.stderr,/Usage: webhelm demo user_tab/);
  }
  const unknown=run('session','user_tab','status');
  assert.equal(unknown.status,1);
  assert.match(unknown.stderr,/unknown command: session user_tab status|usage:/i);
});

test('session tools validates arguments before IPC',()=>{
  for(const args of [['session','tools'],['session','tools','abc','--discovery-ms','5001'],['session','tools','abc','--discovery-ms','x'],['session','tools','abc','--other']]){
    const result=run(...args);
    assert.equal(result.status,1);
    assert.match(result.stderr,/usage: webhelm session tools|--discovery-ms must be/);
  }
});

test('session snapshot validates arguments before IPC',()=>{
  for(const args of [['session','snapshot'],['session','snapshot','abc','--other']]){
    const result=run(...args);
    assert.equal(result.status,1);
    assert.match(result.stderr,/usage: webhelm session snapshot/);
  }
});

test('chatgpt identify rejects invalid markers and extra arguments before IPC',()=>{
  for(const args of [['chatgpt','identify'],['chatgpt','identify','short'],['chatgpt','identify','abcdefghijklmnop','--other']]){
    const result=run(...args);
    assert.equal(result.status,1);
    assert.match(result.stderr,/usage: webhelm chatgpt identify/);
  }
});

test('chatgpt identify has its own detailed help',()=>{
  const result=run('chatgpt','identify','--help');
  assert.equal(result.status,0);
  assert.match(result.stdout,/first ten ordinary visible Recents/);
  assert.match(result.stdout,/Inconclusive exits nonzero/);
});


test('Design Mode CLI is retired; Session Helper is the only agent entry point',()=>{
  assert.match(run('session','start','--help').stdout,/--file HTML_FILE/);
  assert.doesNotMatch(run('--help').stdout,/webhelm design /);
  for(const args of [['design'],['design','start'],['design','bind','session','23'],
    ['help','design'],['design','--help']]){
    const res=run(...args);
    assert.equal(res.status,1,args.join(' '));
    assert.match(res.stderr,/unknown (command|help topic)/);
  }
  for(const args of [['--file'],['--file','index.html','--url','https://example.com'],
    ['--file','a.html','--file','b.html']]){
    const result=run('session','start',...args);
    assert.equal(result.status,1);
    assert.match(result.stderr,/exactly one of --url URL or --file HTML_FILE/);
  }
});

test('Action-specific help and profile read one manifest without importing the Action',()=>{
 const site=path.join(platformDir,'z');
 writeFileSync(path.join(site,'manifest.yaml'),`platform: z
actions:
  new-turn:
    path: actions/_new_turn.mjs
    title: Send a turn
    description: Submit a message once.
    fields:
      message:
        type: string
        description: Message to submit.
        required: true
        max_chars: 120
`);
 writeFileSync(path.join(site,'actions/_new_turn.mjs'),"throw Error('help must never import this module')");
 try{
  const r=run('platform','run','z','new-turn','--help'),r2=run('help','platform','run','z','new-turn');
  assert.equal(r.status,0,r.stderr);assert.equal(r2.stdout,r.stdout);
  assert.match(r.stdout,/Send a turn/);assert.match(r.stdout,/"max_chars": 120/);
  const profile=run('platform','profile','z','new-turn');assert.equal(profile.status,0,profile.stderr);
  const a=JSON.parse(profile.stdout);assert.equal(a.fields.message.required,true);assert.equal(a.title,'Send a turn');
  const whole=run('platform','profile','z');assert.equal(JSON.parse(whole.stdout).actions[0].description,a.description);
  const missing=run('platform','run','z','new-turn','--auto-session');assert.equal(missing.status,1);assert.match(missing.stderr,/missing required field message/);
  assert.notEqual(run('platform','run','z','no-action','--help').status,0);
 }finally{
  writeFileSync(path.join(site,'manifest.yaml'),'platform: z\nactions:\n  new-turn: actions/_new_turn.mjs\n');
  writeFileSync(path.join(site,'actions/_new_turn.mjs'),'export default async function run(){return true}');
 }
});

test('bulk platform profiles match individual profile contracts without browser dispatch',()=>{
 const bulk=run('platform','profile','--all');
 assert.equal(bulk.status,0,bulk.stderr);
 const profiles=JSON.parse(bulk.stdout);
 assert.deepEqual(profiles.map(p=>p.platform),['chatgpt','z']);
 for(const p of profiles){
   const one=run('platform','profile',p.platform);
   assert.equal(one.status,0,one.stderr);
   assert.deepEqual(p,JSON.parse(one.stdout));
 }
 assert.notEqual(run('platform','profile','--all','new-turn').status,0);
});
