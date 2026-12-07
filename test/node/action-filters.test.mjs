import test from 'node:test';
import assert from 'node:assert/strict';
import {SOURCES,groupActions,categoryTags,workflowPlatformCount,WORKFLOWS,matchesWorkflow} from '../../runtime/extension/action-filters.mjs';
const items=[
 {platform:'mixed',name:'publish',source:'Override',tags:['Publishing']},
 {platform:'mixed',name:'inspect',source:'Official',tags:['Research']},
 {platform:'local',name:'post',source:'Local',tags:['Video']},
 {platform:'public',name:'publish',source:'Public',tags:['Publishing']},
 {platform:'read-only',name:'inspect',source:'Official',tags:['Publishing']},
 {platform:'blocked',name:'publish',source:'Conflict',blocked:true,tags:['Publishing']},
];
const packs=[{registry:'Official',platforms:['mixed','preview','read-only'],tags:[],platformCatalog:{
 mixed:{tags:['Research'],actions:[{name:'publish',tags:['Publishing']},{name:'inspect',tags:['Research']}]},
 preview:{tags:['Video'],actions:[{name:'post',tags:['Publishing']}]},
 'read-only':{tags:['Publishing'],actions:[{name:'inspect',tags:['Publishing']}]},
}},{registry:'Local',platforms:['local','mixed'],tags:[]},{registry:'Public',platforms:['public'],tags:[]}];
const names=filters=>[...groupActions(items,packs,filters).keys()].sort();
test('source, category and publish filters are independent and compose',()=>{
 assert.deepEqual(SOURCES,['','Official','Local','Public']);
 assert.deepEqual(categoryTags(items,packs),['Publishing','Research','Video']);
 assert.deepEqual(names({source:'Local'}),['local','mixed']);
 assert.deepEqual(names({source:'Public'}),['public']);
 assert.deepEqual(names({source:'Official',tag:'Video',workflow:"publish"}),['preview']);
 assert.deepEqual(names({source:'Local',tag:'Publishing',workflow:"publish"}),['mixed']);
 assert.deepEqual(names({source:'Local',tag:'Research',workflow:"publish"}),[]);
 assert.deepEqual(names({workflow:"publish"}),['local','mixed','preview','public']);
 assert.equal(workflowPlatformCount(items,packs,"publish"),4);
 assert.equal(workflowPlatformCount(items,packs,"publish",'Local'),2);
 assert.equal(workflowPlatformCount(items,packs,"publish",'Official'),2);
 assert.deepEqual(names({workflow:"publish",query:'inspect'}),[]);
});

test('high-value workflows use actual action capabilities independent of price',()=>{
 assert.deepEqual(WORKFLOWS,["publish","ai-automation","content-creation"]);
 assert.equal(matchesWorkflow({name:"setup_neo",tags:["AI","Development"]},"ai-automation"),true);
 assert.equal(matchesWorkflow({name:"new-turn",tags:["AI","Automation"],credits:0},"ai-automation"),true);
 assert.equal(matchesWorkflow({name:"validate",tags:["Inspection","AI"]},"ai-automation"),false);
 assert.equal(matchesWorkflow({name:"generate",tags:["Creative","Video"],credits:7},"content-creation"),true);
 assert.equal(matchesWorkflow({name:"inspect",tags:["Inspection","Video"]},"content-creation"),false);
 assert.equal(matchesWorkflow({name:"monitor",tags:["Publishing","Social"]},"publish"),false);
 assert.equal(matchesWorkflow({name:"publish",blocked:true,tags:["Publishing"]},"publish"),false);
});
