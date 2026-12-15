import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root=fs.mkdtempSync('/tmp/whpr-');
process.env.WEBHELM_CONFIG_ROOT=path.join(root,'cfg');
process.env.WEBHELM_LOCAL_ROOT=path.join(root,'local');
process.env.WEBHELM_PROFILE='default';
const {createProfile,requireProfile}=await import('../../runtime/profile-selection.mjs');
const {prepareRenameLayout,moveRenamedProfile,migrateProfileWorkspace}=await import('../../runtime/core/control/profile-rename.mjs');
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
function fixture(name){
 const old=createProfile(name);
 fs.mkdirSync(old.profile_dir);
 fs.writeFileSync(path.join(old.profile_dir,'cookies.fixture'),'persistent-data');
 fs.writeFileSync(path.join(old.config,'managed-chrome.json'),JSON.stringify({pid:123,port:24101,profile_dir:old.profile_dir}));
 fs.writeFileSync(path.join(old.config,'settings.json'),JSON.stringify({idlePort:24102}));
 return old;
}
test('rename validates both identities without overwriting or touching default',()=>{
 const old=fixture('source');
 const existing=fixture('existing');
 assert.throws(()=>prepareRenameLayout('source','existing'),/already exists/);
 assert.throws(()=>prepareRenameLayout('source','source'),/Invalid Profile rename/);
 assert.throws(()=>prepareRenameLayout('source','default'),/Invalid Profile rename/);
 assert.throws(()=>prepareRenameLayout('default','new'),/Invalid Profile rename/);
 assert.throws(()=>prepareRenameLayout('source','../escape'),/Profile name/);
 assert.equal(fs.readFileSync(path.join(old.profile_dir,'cookies.fixture'),'utf8'),'persistent-data');
 assert.equal(fs.readFileSync(path.join(existing.profile_dir,'cookies.fixture'),'utf8'),'persistent-data');
});
test('rename moves both trees and migrates the group before clearing the receipt',async()=>{
 const old=fixture('before');
 const next=moveRenamedProfile(prepareRenameLayout('before','after'));
 assert.equal(fs.existsSync(old.config),false);assert.equal(fs.existsSync(old.local),false);
 assert.deepEqual(requireProfile('after'),next);
 assert.equal(fs.readFileSync(path.join(next.profile_dir,'cookies.fixture'),'utf8'),'persistent-data');
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(next.config,'managed-chrome.json'))),{pid:123,port:24101,profile_dir:next.profile_dir});
 const marker=path.join(next.config,'profile-rename.json');
 assert.ok(fs.existsSync(marker));
 await assert.rejects(migrateProfileWorkspace(async()=>({name:'WebHelm - before',deferred:'leased-tabs'}),{activeLegacySessions:0,profile:'after',configRoot:next.config}),/not ready/);
 assert.ok(fs.existsSync(marker));
 await migrateProfileWorkspace(async(_session,method,args)=>{
  assert.equal(method,'workspace.migrateDefault');
  assert.deepEqual(args,{activeLegacySessions:0,profile:'after',previousProfile:'before'});
  return {name:'WebHelm - after',migrated:true};
 },{activeLegacySessions:0,profile:'after',configRoot:next.config});
 assert.equal(fs.existsSync(marker),false);
});
test('failed second directory move restores original data, identity and ports',()=>{
 const old=fixture('rollback');
 const layout=prepareRenameLayout('rollback','newname');
 const previous=fs.readFileSync(path.join(old.config,'managed-chrome.json'),'utf8');
 assert.throws(()=>moveRenamedProfile(layout,{rename:(from,to)=>{
  if(from===old.config)throw Error('injected config move failure');
  fs.renameSync(from,to);
 }}),/injected config move failure/);
 assert.deepEqual(requireProfile('rollback'),old);
 assert.equal(fs.readFileSync(path.join(old.profile_dir,'cookies.fixture'),'utf8'),'persistent-data');
 assert.equal(fs.readFileSync(path.join(old.config,'managed-chrome.json'),'utf8'),previous);
 assert.equal(fs.existsSync(layout.next.config),false);assert.equal(fs.existsSync(layout.next.local),false);
 assert.equal(fs.existsSync(path.join(old.config,'profile-rename.json')),false);
});
