import test from 'node:test';
import assert from 'node:assert/strict';
import {validateOutputSchema,validateOutput,healagentCommand} from '../../runtime/action-output.mjs';
const schema={type:'object',properties:{status:{type:'string',const:'submitted'},thread_id:{type:['string','null']},items:{type:'array',items:{type:'integer'}}},required:['status','thread_id'],additionalProperties:false};
test('validates strict shared Action output contracts',()=>{
  validateOutputSchema(schema);
  validateOutput(schema,{status:'submitted',thread_id:null,items:[1,2]});
  for(const value of [{status:'submitted'},{status:'fake',thread_id:'a'},{status:'submitted',thread_id:1},{status:'submitted',thread_id:'a',extra:true},{status:'submitted',thread_id:'a',items:[1.5]}])
    assert.throws(()=>validateOutput(schema,value));
  assert.throws(()=>validateOutputSchema({type:'object',pattern:'ignored'}));
  assert.throws(()=>validateOutputSchema({type:'object',required:['undeclared']}));
  assert.throws(()=>validateOutput({type:'object'},{a:undefined}));
});
test('healagent argv is explicit, never a shell string',()=>{
  assert.deepEqual(healagentCommand('["/tmp/agent","--flag"]'),['/tmp/agent','--flag']);
  assert.equal(healagentCommand(undefined),null);
  for(const value of ['codex exec',[],[1],[''],['x\0']])assert.throws(()=>healagentCommand(value));
});
