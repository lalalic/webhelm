import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';



import {actionDefinition} from '../../runtime/platforms.mjs';
test('legacy and new action pricing, defaults zero, invalid prices rejected',()=>{
 const manifest={platform:'fixture',actions:{free:'actions/a.mjs',default:{path:'actions/b.mjs'},paid:{path:'actions/c.mjs',credits:3},zero:{path:'actions/d.mjs',credits:0},bad:{path:'actions/e.mjs',credits:-1},float:{path:'actions/f.mjs',credits:1.2}}};
 assert.equal(actionDefinition(manifest,'free').credits,0);
 assert.equal(actionDefinition(manifest,'default').credits,0);
 assert.equal(actionDefinition(manifest,'zero').credits,0);
 assert.equal(actionDefinition(manifest,'paid').credits,3);
 assert.throws(()=>actionDefinition(manifest,'bad'),/invalid credits/);
 assert.throws(()=>actionDefinition(manifest,'float'),/invalid credits/);
});
test('wallet bridge is optional and never creates a local wallet without an Official bundle',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-no-billing-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 process.env.WEBHELM_PACKS_HOME=path.join(root,'registry');
 process.env.WEBHELM_CONFIG_ROOT=path.join(root,'config');
 const {localCredits}=await import('../../runtime/local-credits.mjs');
 assert.deepEqual(await localCredits().status(),{available:false,balance:null,usage:[],history:[],pending:[]});
 assert.deepEqual(await localCredits().refresh(),await localCredits().status());
 await assert.rejects(localCredits().topup(100),/Install or update Official Actions/);
 await assert.rejects(localCredits().importReceipt({}),/Install or update Official Actions/);
 assert.equal(fs.existsSync(path.join(root,'config','credits.sqlite3')),false);
});
