import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {restartPlan,forcedRestartPlan,writeHandoff,readHandoff,restoreHandoff,handoffPath} from '../../runtime/core/session/handoff.mjs';
import {workspaceOperation} from '../../runtime/core/control/workspace-operation.mjs';
const session=()=>({session_id:'session',workspace:'WeChat',targetId:'target',rootTargetId:'target',targets:new Set(['target']),leasedTabs:new Map([['target',7]]),idleUrls:new Map([['target','http://127.0.0.1:19481/helm.html?workspace=WeChat&role=idle']]),initScripts:new Map()});
const workspace=()=>({name:'WeChat',initialized:true,blockRuntimeRestart:false,groupId:2,leasedTabIds:[7],tabs:[{tabId:7,groupId:2,url:'https://example.com'}]});
test('only explicitly restart-tolerant quiescent single-tab Sessions can hand off',()=>{
 const s=session(),sessions=new Map([[s.session_id,s]]),w=workspace();
 const plan=restartPlan(sessions,[w]);
 assert.equal(plan.restart_allowed,true);assert.equal(plan.records[0].tab_id,7);
 for(const change of [{inFlight:1},{pendingEffects:1},{healing:'provider'},{userAction:{}},{localFileServer:{}},{demoEngine:{}},{closing:true},{poisoned:true},{targets:new Set(['target','popup'])}]){
  assert.equal(restartPlan(new Map([[s.session_id,{...s,...change}]]),[w]).restart_allowed,false);
 }
 assert.equal(restartPlan(sessions,[{...w,blockRuntimeRestart:true}]).blocking_session_count,1);
 assert.equal(restartPlan(sessions,[{...w,leasedTabIds:[7,8]}]).blocking_lease_count,1);
 assert.equal(restartPlan(sessions,[w],['session']).restart_allowed,false);
 assert.equal(restartPlan(new Map(),[w]).restart_allowed,false);
});
test('two handoffs preserve original Session and Tab without navigation, changed identity refuses adoption',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'wh-handoff-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const s=session(),w=workspace(),chrome={pid:10,endpoint:'http://127.0.0.1:9222'};
 let sessions=new Map([[s.session_id,s]]);
 const calls=[];
 const browser={send:async(method,args)=>{calls.push(method);assert.equal(method,'Target.getTargetInfo');return {targetInfo:{targetId:args.targetId,type:'page',url:'https://example.com'}}}};
 for(let i=0;i<2;i++){
  const {records}=restartPlan(sessions,[w]);
  writeHandoff(root,records,chrome);
  assert.throws(()=>writeHandoff(root,records,chrome),/Unresolved/);
  const receipt=readHandoff(root);assert.deepEqual(receipt.sessions,records);
  sessions=new Map();
  const opts={receipt,sessions,browser,extensionCall:async()=>({workspaces:[w]}),makeSession:()=>session(),attach:async(_s,target)=>{assert.equal(target,'target');calls.push('attach')},makeExtendedHelpers:async()=>({})};
  await assert.rejects(restoreHandoff({...opts,extensionCall:async()=>({workspaces:[{...w,tabs:[{...w.tabs[0],url:'https://changed.example'}]}]})}),/identity changed/);
  assert.equal(sessions.size,0);
  assert.equal(await restoreHandoff(opts),1);assert.equal(sessions.get('session').leasedTabs.get('target'),7);
  fs.unlinkSync(handoffPath(root));
 }
 assert.deepEqual(calls,['Target.getTargetInfo','Target.getTargetInfo','attach','Target.getTargetInfo','Target.getTargetInfo','attach']);
});
test('Workspace management forwards explicit restart tolerance',async()=>{
 let args;
 await workspaceOperation({op:'workspace-configure',name:'WeChat',block_runtime_restart:false},async(_s,method,value)=>{args={method,value};});
 assert.equal(args.method,'workspace.configure');assert.equal(args.value.blockRuntimeRestart,false);
 await assert.rejects(workspaceOperation({op:'workspace-configure',name:'WeChat',block_runtime_restart:'false'},()=>{}),/boolean/);
});


test('forced handoff ignores ordinary blockers but protects all resident Sessions',()=>{
 const s=session(),w=workspace();
 const other={...s,session_id:'ordinary',workspace:'WebHelm',targetId:'other',rootTargetId:'other',targets:new Set(['other']),leasedTabs:new Map([['other',8]])};
 const sessions=new Map([[s.session_id,s],[other.session_id,other]]);
 const groups=[w,{name:'WebHelm',initialized:true,blockRuntimeRestart:true,groupId:3,leasedTabIds:[8],tabs:[{tabId:8,groupId:3,url:'https://example.com'}]}];
 assert.equal(restartPlan(sessions,groups).restart_allowed,false);
 const plan=forcedRestartPlan(sessions,groups);assert.equal(plan.restart_allowed,true);assert.deepEqual(plan.records.map(r=>r.session_id),['session']);
 s.inFlight=1;assert.throws(()=>forcedRestartPlan(sessions,groups),/cannot be safely handed off/);
});
