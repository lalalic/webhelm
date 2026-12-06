import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
test('Actions checkout is resolved from explicit install-path link',t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'wh-linked-local-')));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const repo=path.join(root,'repo'),home=path.join(root,'install');
 fs.mkdirSync(path.join(repo,'platforms'),{recursive:true});fs.mkdirSync(home);
 const git=(...args)=>execFileSync('git',['-C',repo,...args],{stdio:['ignore','pipe','pipe'],encoding:'utf8'}).trim();
 git('init','-q','-b','main');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
 fs.writeFileSync(path.join(repo,'platforms','.keep'),'');git('add','.');git('commit','-qm','fixture');
 fs.symlinkSync(path.join(repo,'platforms'),path.join(home,'platforms'));
 const source=new URL('../../runtime/actions-repo.mjs',import.meta.url).href;
 const result=JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',`import {ensureActions} from ${JSON.stringify(source)};console.log(JSON.stringify(await ensureActions()))`],{encoding:'utf8',env:{...process.env,WEBHELM_ACTIONS_HOME:home}}));
 assert.equal(result.actions_home,repo);assert.equal(result.platform_dir,path.join(home,'platforms'));assert.equal(result.revision,git('rev-parse','--short','HEAD'));
});
