import test from 'node:test';
import assert from 'node:assert/strict';
import {checkSilentUpgradeTabs} from '../../runtime/extension-upgrade-preflight.mjs';
const root='chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/';
const idle=(overrides={})=>({id:5,windowId:2,groupId:3,active:false,url:root+'helm.html?workspace=WebHelm&role=idle',...overrides});
const groups=[{id:3,windowId:2,title:'WebHelm'}];
test('silent upgrade preflight validates ownership without touching non-WebHelm tabs',()=>{
 assert.equal(checkSilentUpgradeTabs([idle(),{id:12,url:'https://example.com',active:true}],groups),true);
 for(const tab of [
  idle({active:true}),idle({url:"https://example.com",pendingUrl:root+"helm.html?workspace=WebHelm&role=idle"}),idle({pendingUrl:'chrome-extension://pending'}),
  idle({url:root+'actions.html'}),idle({url:root+'helm.html?workspace=WebHelm&role=lease'}),
  idle({groupId:4}),idle({windowId:9}),idle({url:root+'helm.html?role=idle'}),
 ]){
  assert.throws(()=>checkSilentUpgradeTabs([tab],groups),/silent upgrade deferred/);
 }
 assert.throws(()=>checkSilentUpgradeTabs(null,groups));
});
