import {readFile,unlink,writeFile} from 'node:fs/promises';
import {isAbsolute,normalize} from 'node:path';
import {permittedManagerHelper} from './manager-helper.js';

const [session,marker]=process.argv.slice(2);
try{
  if(!session||!/^[a-f0-9-]{36}$/.test(session)||!marker||!isAbsolute(marker)||normalize(marker)!==marker)throw Error();
  let input='';
  for await(const chunk of process.stdin){
    input+=chunk;
    if(Buffer.byteLength(input)>65536)throw Error();
  }
  const event=JSON.parse(input);
  if(event.session_id!==session||!['Task','Agent'].includes(event.tool_name)||event.agent_id||
    !/^toolu_[A-Za-z0-9]+$/.test(event.tool_use_id??'')||!permittedManagerHelper(event.tool_input))throw Error();
  if(event.hook_event_name==='PreToolUse'){
    await writeFile(marker,event.tool_use_id,{flag:'wx',mode:0o600});
  }else if(['PostToolUse','PostToolUseFailure'].includes(event.hook_event_name)){
    if(await readFile(marker,'utf8')!==event.tool_use_id)throw Error();
    await unlink(marker);
  }else throw Error();
}catch{
  process.stderr.write('The card manager can admit only one scoped foreground helper.\n');
  process.exitCode=2;
}
