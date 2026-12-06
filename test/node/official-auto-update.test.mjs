import test from 'node:test';
import assert from 'node:assert/strict';
import {createOfficialActionsUpdater} from '../../runtime/official-auto-update.mjs';

test('automatic Official updates are opt-in by installation, idle-gated, latest and throttled',async()=>{
 let installed=null,clock=0,idle=true,remote='first',checks=0,begins=0,ends=0;
 const updater=createOfficialActionsUpdater({
  linked:()=>false,
  installed:()=>installed,now:()=>clock,intervalMs:300000,
  canActivate:()=>idle,
  beginActivation(){begins++},
  endActivation:async()=>{ends++},
  install:async options=>{
   checks++;
   if(remote===installed)return {version:remote,alreadyInstalled:true};
   options.beforeActivate();installed=remote;return {version:remote,platforms:17};
  }
 });
 assert.equal((await updater.tick()).status,'not_installed');assert.equal(checks,0);
 installed='first';idle=false;
 assert.equal((await updater.tick()).status,'deferred');assert.equal(checks,0);
 idle=true;
 assert.equal((await updater.tick()).status,'current');assert.equal(checks,1);
 remote='second';clock=299999;
 assert.equal((await updater.tick()).status,'not_due');assert.equal(installed,'first');
 clock=300000;
 assert.equal((await updater.tick()).status,'updated');assert.equal(installed,'second');
 assert.equal(begins,1);assert.equal(ends,1);
});

test('automatic activation defers if Session starts or manual version changes during fetch; network error preserves install',async()=>{
 let revision='first',idle=true,clock=0,mode='busy',begins=0;
 const updater=createOfficialActionsUpdater({
  linked:()=>false,
  installed:()=>revision,now:()=>clock,canActivate:()=>idle,
  beginActivation(){begins++},
  install:async options=>{
   if(mode==='network')throw Error('network unavailable');
   if(mode==='busy')idle=false;
   if(mode==='manual')revision='manual';
   options.beforeActivate();
   revision='new';return {version:revision};
  }
 });
 assert.equal((await updater.tick()).status,'deferred');assert.equal(revision,'first');assert.equal(begins,0);
 clock+=300000;idle=true;mode='manual';
 assert.equal((await updater.tick()).status,'deferred');assert.equal(revision,'manual');assert.equal(begins,0);
 clock+=300000;mode='network';
 assert.equal((await updater.tick()).status,'deferred');assert.equal(revision,'manual');assert.equal(begins,0);
});

test('only one remote check runs concurrently and a failed activation releases the gate',async()=>{
 let resolve,started=0,ended=0;
 const wait=new Promise(r=>{resolve=r});
 const updater=createOfficialActionsUpdater({
  linked:()=>false,
  installed:()=> 'first',beginActivation(){started++},
  endActivation:async()=>{ended++},
  install:async options=>{await wait;options.beforeActivate();throw Error('failed selection')}
 });
 const pending=updater.tick();
 assert.equal((await updater.tick()).status,'busy');
 resolve();
 assert.equal((await pending).status,'deferred');
 assert.equal(started,1);assert.equal(ended,1);
});
