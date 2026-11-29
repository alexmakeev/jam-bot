import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ManagerHelperTurn,permittedManagerHelper} from '../src/manager-helper.js';

const session='session';
const command='original';
const approved={subagent_type:'jam-card-helper',prompt:'Check the supplied neutral case',description:'Check case',run_in_background:false};
const row=<T extends Record<string,unknown>>(value:T)=>({session_id:session,...value});
const dispatch=(input:unknown=approved)=>row({type:'assistant',message:{content:[{type:'tool_use',id:'toolu_original',name:'Task',input}]}});
const started=row({type:'system',subtype:'task_started',tool_use_id:'toolu_original',task_id:'task-1',spawn_depth:1,is_backgrounded:false,
  subagent_type:approved.subagent_type});
const completed=row({type:'system',subtype:'task_notification',tool_use_id:'toolu_original',task_id:'task-1',status:'completed',
  usage:{tool_uses:0,total_tokens:776}});
const result=row({type:'user',message:{content:[{type:'tool_result',tool_use_id:'toolu_original',content:'RESULT'}]}});

test('one native helper binds lifecycle and result to the original foreground call',()=>{
  const turn=new ManagerHelperTurn(session,command);
  assert.equal(turn.accept(dispatch()),false);
  assert.equal(turn.accept(started),true);
  assert.throws(()=>turn.seal(),/not drained/);
  assert.equal(turn.accept(completed),true);
  assert.throws(()=>turn.seal(),/not drained/);
  assert.equal(turn.accept(result),false);
  const [helper]=turn.seal();
  assert.equal(helper?.task,'task-1');
  assert.equal(helper?.usage,776);
  assert.match(helper?.resultDigest??'',/^[a-f0-9]{64}$/);
  assert.throws(()=>turn.accept(result),/does not close/);
});

test('direct work permits no child, and stale, background or denied child frames fail closed',()=>{
  assert.deepEqual(new ManagerHelperTurn(session,command).seal(),[]);
  for(const input of [{...approved,name:'teammate'},{...approved,run_in_background:true},{...approved,team_name:'nested'},
    {...approved,subagent_type:'general-purpose'},{...approved,prompt:'x'.repeat(8193)}])
    assert.equal(permittedManagerHelper(input),false);
  const turn=new ManagerHelperTurn(session,command);
  assert.throws(()=>turn.accept({...started,session_id:'old'}),/changed session/);
  assert.throws(()=>turn.accept({...started,user_message_uuid:'old'}),/changed original/);
  assert.throws(()=>turn.accept(dispatch({...approved,name:'bad'})),/not admitted/);
  turn.accept(dispatch());
  turn.accept(started);
  assert.throws(()=>turn.accept({...completed,status:'failed'}),/safely complete/);
  assert.throws(()=>turn.accept({...completed,usage:{tool_uses:1,total_tokens:1}}),/safely complete/);
  assert.throws(()=>turn.accept(result),/does not close/);
});

test('one child read is bound to its admitted parent and blocks rotation until its result drains',()=>{
  const turn=new ManagerHelperTurn(session,command,'pinned');
  turn.accept(dispatch());
  turn.accept(started);
  const read=row({type:'assistant',parent_tool_use_id:'toolu_original',message:{model:'pinned',content:[
    {type:'tool_use',id:'child-read',name:'mcp__jam_workspace__workspace_read',input:{root:'repository',path:'src/example.ts',limit:1000}},
  ]}});
  const calls:unknown[][]=[];
  const declare=(...args:unknown[])=>{calls.push(args);};
  assert.throws(()=>turn.accept({...read,parent_tool_use_id:'other'},declare),/Unexpected child/);
  assert.throws(()=>turn.accept(read),/not authorized/);
  assert.equal(turn.accept(read,declare),true);
  assert.equal(calls.length,1);
  assert.equal(calls[0]?.[3],'toolu_original');
  assert.throws(()=>turn.accept(read,declare),/not authorized/);
  assert.throws(()=>turn.seal(),/not drained/);
  assert.throws(()=>turn.accept(completed),/safely complete/);
  turn.accept({...completed,usage:{tool_uses:1,total_tokens:1400}});
  assert.throws(()=>turn.seal(),/not drained/);
  turn.accept(result);
  assert.equal(turn.seal()[0]?.read,'child-read');
});

test('bound helper provider failures keep their authenticated category',()=>{
  const providerFrames = [
    [{type:'assistant',message:{model:'pinned',stop_reason:'refusal'}},'refusal'],
    [{type:'stream_event',event:{delta:{stop_reason:'refusal'}}},'refusal'],
    [{type:'system',subtype:'model_refusal_no_fallback'},'refusal'],
    [{type:'assistant',message:{model:'pinned',error:'authentication_failed'}},'authentication'],
    [{type:'result',api_error_status:401},'authentication'],
    [{type:'result',error_status:403},'authentication'],
    [{type:'assistant',message:{model:'pinned',error:'unknown'}},'protocol'],
  ] as const;
  for(const [frame,category] of providerFrames){
    const turn=new ManagerHelperTurn(session,command,'pinned');
    turn.accept(dispatch());
    turn.accept(started);
    assert.throws(()=>turn.accept(row({...frame,parent_tool_use_id:'stale'})),/Unexpected child frame/);
    assert.throws(()=>turn.accept(row({...frame,parent_tool_use_id:'toolu_original',user_message_uuid:'stale'})),/changed original input/);
    assert.throws(()=>turn.accept(row({...frame,parent_tool_use_id:'toolu_original',user_message_uuid:command})),{category});
    assert.throws(()=>turn.seal(),/not drained/);
  }
});

test('parent artifact declarations are rejected until the original helper returns',()=>{
  const output={type:'tool_use',id:'output',name:'StructuredOutput',input:{outcome:'no_change'}};
  const parentOutput=row({type:'assistant',message:{content:[output]}});
  const outputStart=row({type:'stream_event',event:{type:'content_block_start',content_block:{type:'tool_use',name:'StructuredOutput'}}});
  const helper=dispatch().message.content[0];
  for(const content of [[output,helper],[helper,output]]) {
    const turn=new ManagerHelperTurn(session,command);
    assert.throws(()=>turn.accept(row({type:'assistant',message:{content}})),{detail:'artifact-before-helper-drain'});
    assert.deepEqual(turn.seal(),[]);
  }
  const turn=new ManagerHelperTurn(session,command);
  turn.accept(dispatch());
  for(const frame of [parentOutput,outputStart])
    assert.throws(()=>turn.accept(frame),{detail:'artifact-before-helper-drain'});
  turn.accept(started);
  assert.throws(()=>turn.accept({...parentOutput,parent_tool_use_id:'toolu_original',message:{...parentOutput.message,model:undefined}}),/not authorized/);
  turn.accept(completed);
  for(const frame of [parentOutput,outputStart])
    assert.throws(()=>turn.accept(frame),{detail:'artifact-before-helper-drain'});
  turn.accept(result);
  assert.equal(turn.accept(outputStart),false);
  assert.equal(turn.accept(parentOutput),false);
});
