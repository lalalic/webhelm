import test from 'node:test';
import assert from 'node:assert/strict';
import {platformSummary} from '../../runtime/extension/platform-summary.mjs';
import {releaseCatalog} from '../../runtime/official-release.mjs';
test('signed preview and installed descriptions are available before and after installation',()=>{
 const catalog=releaseCatalog({manifests:{example:{display_name:'Example',description:'Search posts and inspect comments.',actions:{search:{title:'Search posts'}}}}});
 const offer={registry:'Official',platformCatalog:catalog};
 assert.equal(platformSummary('example',[],[offer]),'Search posts and inspect comments.');
 assert.equal(platformSummary('example',[{source:'Official',platformDescription:catalog.example.description}],[]),catalog.example.description);
 assert.equal(platformSummary('example',[{source:'Official',platformDescription:catalog.example.description}], [offer]),catalog.example.description);
});
test('local descriptions complement official capabilities; older manifests fall back to action titles',()=>{
 const offer={registry:'Official',platformCatalog:{example:{description:'Search posts.'}}};
 assert.equal(platformSummary('example',[{source:'Local',platformDescription:'Export drafts.'}], [offer]),'Search posts. · Export drafts.');
 assert.equal(platformSummary('example',[{source:'Local',title:'Inspect library'},{source:'Local',title:'Search music'},{blocked:true,title:'Failed'}],[]),'Inspect library · Search music');
 assert.equal(platformSummary('example',[],[{registry:'Official',platformCatalog:{example:{actions:[{title:'Search posts'}]}}}]),'Search posts');
});
