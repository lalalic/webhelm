import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-overlay-'));
process.env.WEBHELM_PLATFORM_DIR=path.join(root,'local');
process.env.WEBHELM_PACKS_HOME=path.join(root,'official');
const {resolveAction,resolveAutomaticAction,invokePlatformAction,listActionCatalog,platformManifest,platformHeartbeatManifest,platformQueueFiles,removeLocalPlatform,localPlatformCatalog}=await import('../../runtime/platforms.mjs');
const {installPublicPack,removePublicPack,installedPublicCatalog,listPublicCatalog,publicPackSources,defaultPublicRoot}=await import('../../runtime/public-packs.mjs');
const local=process.env.WEBHELM_PLATFORM_DIR,official=process.env.WEBHELM_PACKS_HOME;
function put(base,platform,actions,extra=''){
 const dir=path.join(base,platform);fs.mkdirSync(path.join(dir,'actions'),{recursive:true});
 let yaml='platform: '+platform+'\n'+extra+'actions:\n';
 for(const [action,{value,credits=0}] of Object.entries(actions)){
  const file=action.replaceAll('_','-')+'.mjs';
  yaml+='  '+action+':\n    path: actions/'+file+'\n    credits: '+credits+'\n';
  fs.writeFileSync(path.join(dir,'actions',file),'export default async()=>'+JSON.stringify(value));
 }
 fs.writeFileSync(path.join(dir,'manifest.yaml'),yaml);return dir;
}
async function run(name){return invokePlatformAction('fixture',name,{config:{},helpers:{}})}
function packDir(slug,version,actions){
 const dir=path.join(official,slug,'versions',version,'platforms');
 put(dir,'fixture',actions);const cur=path.join(official,slug,'current');
 fs.rmSync(cur,{force:true});fs.symlinkSync(path.dirname(dir),cur);
}
function npmFixture(version,actions,extra='',overrides={}){
 const dir=fs.mkdtempSync(path.join(root,'npm-src-'));
 const manifest={name:'@fixture/webhelm-test',version,keywords:['webhelm-actions'],webhelm:{platforms:['fixture'],tags:['community']},files:['platforms'],scripts:{prepack:'node -e "throw Error(123)"'},...overrides};
 fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify(manifest));
 put(path.join(dir,'platforms'),'fixture',actions,extra);
 for(const platform of manifest.webhelm.platforms.filter(p=>p!=='fixture'))
   put(path.join(dir,'platforms'),platform,{read:{value:platform}});
 const info=JSON.parse(execFileSync('npm',['pack','--ignore-scripts','--json'],{cwd:dir,encoding:'utf8'}))[0];
 const data=fs.readFileSync(path.join(dir,info.filename)),url='https://registry.npmjs.org/@fixture/webhelm-test/-/fixture-'+version+'.tgz';
 const meta={...manifest,dist:{tarball:url,integrity:'sha512-'+createHash('sha512').update(data).digest('base64')}};
 const fetch=async target=>{
  if(target.includes('/-/v1/search?'))return Response.json({objects:[{package:{name:meta.name}}]});
  if(target===url)return new Response(data);
  if(target.endsWith('/latest')||target.endsWith('/'+version))return Response.json(meta);
  return new Response('',{status:404});
 };
 return {meta,fetch,data,url};
}
test('official/public/local overlay, conflicts, updates, deletion fallback, public installation integrity',async t=>{
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 packDir('official-one','1.0.0',{shared:{value:'official',credits:4},base:{value:'base'}});
 const localDir=put(local,'fixture',{shared:{value:'local'},custom:{value:'custom'}},'description: Local fixture capabilities\n');
 assert.equal(listActionCatalog().items.find(a=>a.name==='custom').platformDescription,'Local fixture capabilities');
 assert.equal(await run('base'),'base');assert.equal(await run('shared'),'local');assert.equal(await run('custom'),'custom');
 assert.equal(resolveAction('fixture','shared').source,'Override');
 assert.equal(resolveAction('fixture','shared').credits,0);
 packDir('official-one','2.0.0',{shared:{value:'official-v2',credits:7},base:{value:'base-v2'}});
 assert.equal(await run('base'),'base-v2');assert.equal(await run('shared'),'local');
 put(local,'fixture',{custom:{value:'custom'}});
 assert.equal(await run('shared'),'official-v2');assert.equal(resolveAction('fixture','shared').credits,7);
 const fixture=npmFixture('1.0.0',{shared:{value:'public'},community:{value:'community'}},'',{webhelm:{platforms:['fixture','second'],tags:['community']}});
 const catalog=await listPublicCatalog({fetch:fixture.fetch});
 assert.equal(catalog.packs[0].slug,fixture.meta.name);assert.equal(catalog.packs[0].installedVersion,null);
 await installPublicPack(fixture.meta.name,'1.0.0',{fetch:fixture.fetch});
 assert.equal(publicPackSources()[0].version,'1.0.0');assert.equal(await run('community'),'community');
 assert.equal(resolveAction('fixture','community').source,'Public');
 assert.equal(platformHeartbeatManifest('fixture').keep_alive,undefined);
 assert.throws(()=>resolveAutomaticAction('fixture','community'),/explicit execution/);
 assert.throws(()=>resolveAction('fixture','shared'),/conflicting downloaded action/);
 assert.equal(listActionCatalog().items.find(a=>a.name==='shared').blocked,true);
 assert.equal(platformManifest('fixture').actions.shared,undefined);
 assert.equal((await listPublicCatalog({fetch:fixture.fetch})).packs[0].installedVersion,'1.0.0');
 put(local,'fixture',{shared:{value:'override'},custom:{value:'custom'}});
 assert.equal(await run('shared'),'override');
 assert.equal(resolveAction('fixture','shared').source,'Override');
 // Public selection is independent of Local and Official.
 assert.equal(removePublicPack(fixture.meta.name,{platform:'fixture'}).removed,true);
 assert.deepEqual(publicPackSources()[0].enabledPlatforms,['second']);
 assert.equal(resolveAction('second','read').source,'Public');
 assert.throws(()=>resolveAction('fixture','community'),/unknown action/);
 assert.equal(await run('shared'),'override');
 await installPublicPack(fixture.meta.name,'1.0.0',{platform:'fixture',fetch:fixture.fetch});
 assert.deepEqual(publicPackSources()[0].enabledPlatforms,['fixture','second']);
 assert.equal(await run('community'),'community');
 const next=npmFixture('2.0.0',{shared:{value:'public-v2'},community:{value:'community-v2'}});
 assert.equal((await listPublicCatalog({fetch:next.fetch})).packs[0].update,true);
 await installPublicPack(next.meta.name,'2.0.0',{fetch:next.fetch});
 assert.equal(await run('community'),'community-v2');assert.equal(await run('shared'),'override');
 assert.equal(fs.readFileSync(path.join(localDir,'actions','shared.mjs'),'utf8'),'export default async()=>"override"');
 const invalid=npmFixture('3.0.0',{community:{value:'unsafe'}},'keep_alive: {action: community}\n');
 await assert.rejects(installPublicPack(invalid.meta.name,'3.0.0',{fetch:invalid.fetch}),/automatic queues or heartbeats/);
 const tampered=npmFixture('3.0.0',{community:{value:'tampered'}});
 await assert.rejects(installPublicPack(tampered.meta.name,'3.0.0',{fetch:async u=>u===tampered.url?new Response(Buffer.from('bad')):tampered.fetch(u)}),/integrity mismatch/);
 assert.equal(publicPackSources()[0].version,'2.0.0');
 assert.equal(await run('community'),'community-v2');
 assert.equal(removePublicPack(next.meta.name).removed,true);
 assert.equal(removePublicPack(next.meta.name).removed,false);
 assert.deepEqual(installedPublicCatalog(),[]);
 assert.throws(()=>resolveAction('fixture','community'),/unknown action/);
 assert.equal(await run('shared'),'override');
 await installPublicPack(next.meta.name,'2.0.0',{fetch:next.fetch});
 assert.equal(await run('community'),'community-v2');
 assert.equal(installedPublicCatalog()[0].installedVersion,'2.0.0');
 assert.throws(()=>removePublicPack('../unsafe'),/Invalid npm/);
 assert.equal(platformQueueFiles().length,0);
 packDir('official-two','1.0.0',{base:{value:'duplicate'}});
 assert.throws(()=>resolveAction('fixture','base'),/conflicting downloaded action/);
 assert.equal(await run('shared'),'override');
 // Local deletion only removes the named real directory.
 const extra=put(local,'delete-me',{test:{value:'fixture'}});
 const untouched=put(local,'untouched',{test:{value:'untouched'}});
 fs.symlinkSync(untouched,path.join(extra,'external-link'));
 fs.symlinkSync(untouched,path.join(local,'bad-link'));
 assert.throws(()=>removeLocalPlatform('bad-link'),/regular local platform/);
 assert.throws(()=>removeLocalPlatform('../untouched'),/invalid platform/);
 assert.ok(localPlatformCatalog().some(p=>p.slug==='delete-me'));
 assert.deepEqual(removeLocalPlatform('delete-me'),{platform:'delete-me',removed:true});
 assert.equal(fs.existsSync(extra),false);assert.ok(fs.existsSync(untouched));
 assert.equal(removeLocalPlatform('delete-me').removed,false);
 assert.equal(await run('shared'),'override');
 assert.ok(fs.existsSync(path.join(localDir,'manifest.yaml')));
});
