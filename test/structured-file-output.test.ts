import assert from "node:assert/strict";
import test from "node:test";
import { StructuredTurn } from "../src/structured-turn.js";
import { encodeFileOutput, fileOutputProtocol, fileOutputTool } from "../src/structured-file-output.js";

const files={outcome:"files",files:[{path:"src/a.ts",replacements:[{before:"old",after:"new"}]}]};
const origin={session:"test-session",input:"test-input",model:"claude-opus-5-5",output:fileOutputProtocol};
const identity={session_id:origin.session,user_message_uuid:origin.input,user_message_uuids:[origin.input]};
function assistant(input:unknown) {
  return {...identity,type:"assistant",message:{model:origin.model,content:[{type:"tool_use",name:fileOutputTool,id:"artifact",input}]}};
}
function result(output:unknown) {
  return {...identity,type:"result",subtype:"success",is_error:false,stop_reason:"tool_use",terminal_reason:"completed",
    structured_output:output,num_turns:1,queued_turn_count:0,modelUsage:{[origin.model]:{}},permission_denials:[]};
}

test("typed file output retains only its correlated original terminal artifact",()=>{
  const turn=new StructuredTurn(origin);
  turn.receive(assistant(files));
  assert.equal(turn.receive(result(files)),JSON.stringify({files:files.files}));
  const tool = new StructuredTurn(origin);
  const {user_message_uuid: _, user_message_uuids: __, ...frame}=assistant(files);
  tool.receive(frame);
  assert.equal(tool.receive(result(files)),JSON.stringify({files:files.files}));
  assert.throws(()=>new StructuredTurn(origin).receive({...frame,user_message_uuid:"other"}),{detail:"artifact-tool"});
  const other=new StructuredTurn(origin);
  other.receive(assistant(files));
  assert.throws(()=>other.receive(result({files:[]})),{detail:"artifact-identity"});
  const duplicate=new StructuredTurn(origin);
  duplicate.receive(assistant(files));
  assert.throws(()=>duplicate.receive(assistant(files)),{detail:"artifact-tool"});
});

test("prose, refusal and authentication remain separately held",()=>{
  const prose=new StructuredTurn(origin);
  prose.receive({...identity,type:"assistant",message:{model:origin.model,content:[]}});
  assert.throws(()=>prose.receive({...result(undefined),stop_reason:"end_turn",result:"Prose only"}),{category:"protocol"});
  for(const item of [{patch:{stop_reason:"refusal"},category:"refusal"},{patch:{api_error_status:401},category:"authentication"}]){
    const turn=new StructuredTurn(origin);
    turn.receive(assistant(files));
    assert.throws(()=>turn.receive({...result(files),...item.patch}),{category:item.category});
  }
});

test("file artifacts preserve valid decision and notes forms and reject mixed or malformed edits",()=>{
  assert.equal(encodeFileOutput({outcome:"decision",decision:{area:"interface",scope:"Choose the supported API shape."}}),
    "Decision required [interface]: Choose the supported API shape.");
  assert.equal(encodeFileOutput({outcome:"no_change"}),'{"files":[]}');
  assert.throws(()=>encodeFileOutput({outcome:"files",files:[]}),/files array with one to 32 edits/);
  assert.match(encodeFileOutput({...files,handoffNotes:"Fixture note"}),/\n\nHandoff notes:\nFixture note$/);
  assert.throws(()=>encodeFileOutput({...files,outcome:"decision",decision:{area:"interface",scope:"Choose shape."}}),/Invalid structured decision/);
  assert.throws(()=>encodeFileOutput({outcome:"files",files:[{path:"src/a.ts",content:"text",replacements:[]}]}),/exactly one of content or nonempty replacements/);
  assert.throws(()=>encodeFileOutput({outcome:"files",files:[{path:"src/a.ts",replacements:[{before:"",after:"new"}]}]}),/nonempty before text and UTF-8 after text/);
});
