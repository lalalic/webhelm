import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {installRegistryPack,rollbackRegistryPack,removeRegistryPack,installedRegistryCatalog,installMarketplacePack,installOfficialPlatform,enabledOfficialPlatforms,listRegistryCatalog,installAllOfficialActions,OFFICIAL_SLUG} from '../../runtime/registry-packs.mjs';

test('Git commit official catalog, exact verified install, update, rollback, tamper and unsafe entries',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-git-pack-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const src=path.join(root,'source'),dest=path.join(root,'installed');fs.mkdirSync(src);
 const git=(cwd,...args)=>execFileSync('git',['-C',cwd,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 git(src,'init','-q','-b','main');git(src,'config','user.name','Fixture');git(src,'config','user.email','fixture@example.invalid');
 const platform=path.join(src,'platforms','fixture');fs.mkdirSync(path.join(platform,'actions'),{recursive:true});
 fs.writeFileSync(path.join(platform,'manifest.yaml'),'platform: fixture\nactions:\n  example: actions/example.mjs\n');
 fs.writeFileSync(path.join(platform,'actions','example.mjs'),'export default async()=>1');
 fs.writeFileSync(path.join(src,'platforms','_shared.mjs'),'export const shared=1');
 const other=path.join(src,'platforms','other');fs.mkdirSync(path.join(other,'actions'),{recursive:true});
 fs.writeFileSync(path.join(other,'manifest.yaml'),'platform: other\nactions:\n  example: actions/example.mjs\n');
 fs.writeFileSync(path.join(other,'actions','example.mjs'),'export default async()=>3');
 const commit=()=>{git(src,'add','.');git(src,'commit','-qm','fixture');return git(src,'rev-parse','HEAD')};
 let version=commit();
 const first=version;
 const fetchCommit=async(repo,v)=>git(repo,'-c','protocol.file.allow=always','fetch','--depth=1',src,v);
 const fetch=async url=>{
  const tree=git(src,'rev-parse',version+'^{tree}');
  if(url.endsWith('/commits/main'))return Response.json({sha:version,commit:{tree:{sha:tree}}});
  if(url.includes('/git/trees/'))return Response.json({sha:tree,truncated:false,tree:[{path:'platforms/fixture/manifest.yaml',type:'blob',mode:'100644'},{path:'platforms/other/manifest.yaml',type:'blob',mode:'100644'}]});
  throw Error('unexpected catalog URL');
 };
 const options={root:dest,fetchCommit,fetch};
 const indexSha='a'.repeat(40);
 const index={schema:1,platforms:{fixture:{title:'Fixture',tags:['AI','Creative'],actions:[{name:'example',title:'Example',description:'Read the example page',tags:['AI','Automation'],credits:0,fields:{query:{type:'string',description:'Search query',max_chars:30}}}]}}};
 const indexed=await listRegistryCatalog({...options,fetch:async url=>{
  if(url.endsWith('/git/blobs/'+indexSha))return Response.json({sha:indexSha,encoding:'base64',content:Buffer.from(JSON.stringify(index)).toString('base64')});
  const r=await fetch(url);
  if(url.includes('/git/trees/')){const j=await r.json();j.tree.push({path:'platforms/_catalog.json',type:'blob',mode:'100644',sha:indexSha});return Response.json(j)}
  return r;
 }});
 assert.deepEqual(indexed.packs[0].platformCatalog.fixture,index.platforms.fixture);
 const catalog=await listRegistryCatalog(options);
 assert.equal(catalog.packs[0].slug,OFFICIAL_SLUG);assert.deepEqual(catalog.packs[0].platforms,['fixture','other']);
 const installed=await installAllOfficialActions(options);
 assert.equal(installed.platforms,2);
 assert.ok(fs.existsSync(path.join(installed.path,'platforms/other/actions/example.mjs')));
 assert.equal(installed.version,first);
 assert.equal((await installAllOfficialActions(options)).alreadyInstalled,true);
 assert.equal(fs.readFileSync(path.join(installed.path,'platforms/_shared.mjs'),'utf8'),'export const shared=1');
 assert.equal((await listRegistryCatalog(options)).packs[0].installedVersion,first);
 assert.equal(removeRegistryPack(OFFICIAL_SLUG,options).removed,true);
 assert.equal(removeRegistryPack(OFFICIAL_SLUG,options).removed,false);
 assert.deepEqual(installedRegistryCatalog(dest),[]);
 assert.equal((await listRegistryCatalog(options)).packs[0].installedVersion,null);
 assert.equal((await installMarketplacePack(OFFICIAL_SLUG,first,options)).version,first);
 assert.equal(installedRegistryCatalog(dest)[0].installedVersion,first);
 assert.throws(()=>removeRegistryPack('../unsafe',options),/Unknown official/);
 // A verified repository cache is shared, but individual platform
 // selections control resolver visibility independently.
 await installOfficialPlatform(OFFICIAL_SLUG,first,'fixture',options);
 assert.deepEqual(enabledOfficialPlatforms(dest),['fixture']);
 const {platformSources}=await import('../../runtime/platforms.mjs');
 const local=path.join(root,'local');
 assert.deepEqual([...platformSources(local,dest).keys()],['fixture']);
 await installOfficialPlatform(OFFICIAL_SLUG,first,'other',options);
 assert.deepEqual(enabledOfficialPlatforms(dest),['fixture','other']);
 assert.equal(removeRegistryPack(OFFICIAL_SLUG,{...options,platform:'fixture'}).removed,true);
 assert.deepEqual([...platformSources(local,dest).keys()],['other']);
 assert.deepEqual((await listRegistryCatalog(options)).packs[0].enabledPlatforms,['other']);
 await assert.rejects(installOfficialPlatform(OFFICIAL_SLUG,first,'missing',options),/Unknown official platform/);


 fs.writeFileSync(path.join(platform,'actions','example.mjs'),'export default async()=>2');version=commit();
 assert.equal((await listRegistryCatalog(options)).packs[0].update,true);
 await assert.rejects(installAllOfficialActions({...options,beforeActivate(){throw Error('busy during download')}}),/busy during download/);
 assert.equal(path.basename(fs.realpathSync(path.join(dest,OFFICIAL_SLUG,'current'))),first);
 await installAllOfficialActions({...options,preserveSelection:true});
 assert.deepEqual(enabledOfficialPlatforms(dest),['other'],'automatic update must not re-enable removed platform');
 await installAllOfficialActions(options);
 assert.deepEqual(enabledOfficialPlatforms(dest),['fixture','other'],'explicit --all enables every platform');
 const current=path.join(dest,OFFICIAL_SLUG,'current');
 assert.equal(fs.readFileSync(path.join(current,'platforms/fixture/actions/example.mjs'),'utf8'),'export default async()=>2');
 await rollbackRegistryPack(OFFICIAL_SLUG,first,options);
 assert.equal(fs.readFileSync(path.join(current,'platforms/fixture/actions/example.mjs'),'utf8'),'export default async()=>1');
 fs.writeFileSync(path.join(dest,OFFICIAL_SLUG,'versions',version,'platforms/fixture/actions/example.mjs'),'tampered');
 await assert.rejects(rollbackRegistryPack(OFFICIAL_SLUG,version,options),/differs/);
 assert.equal(path.basename(fs.realpathSync(current)),first);
 fs.symlinkSync('/etc/passwd',path.join(platform,'actions','bad.mjs'));version=commit();
 await assert.rejects(installRegistryPack(OFFICIAL_SLUG,version,options),/Unsafe official tree entry/);
 await assert.rejects(installRegistryPack(OFFICIAL_SLUG,'../bad',options),/full Git commit SHA/);
 assert.equal(path.basename(fs.realpathSync(current)),first);
});
test('pack help documents public GitHub and npm installs',async()=>{
 const {cliHelp}=await import('../../runtime/cli-help.mjs');
 assert.match(cliHelp(['pack']),/Official GitHub/);
 assert.match(cliHelp(['pack','install']),/exact public GitHub commit/);
 assert.match(cliHelp(['pack','install']),/pack install --all/);
 assert.match(cliHelp(['pack','rollback']),/exact public GitHub commit/);
});

test('CLI rejects --all with a specific commit, other options, or public installs',()=>{
 const cli=new URL('../../bin/webhelm.mjs',import.meta.url);
 for(const args of [['pack','install','--all','extra'],['pack','install','webhelm-actions','--all'],['pack','install-public','--all'],['pack','rollback','--all']]){
  assert.throws(()=>execFileSync(process.execPath,[cli.pathname,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}),e=>e.status!==0&&String(e.stderr).includes('--all is supported only'));
 }
});
