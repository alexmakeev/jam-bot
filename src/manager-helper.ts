import {createHash} from 'node:crypto';
import {fileOutputTool} from './structured-file-output.js';
import {structuredProviderFailure,StructuredTurnError} from './structured-turn.js';

export const helperReadTool='mcp__jam_workspace__workspace_read';
const helperType='jam-card-helper';
const taskInputFields=new Set(['description','prompt','run_in_background','subagent_type']);

type RecordValue=Record<string,unknown>;

function record(value:unknown):RecordValue {
  return value&&typeof value==='object'&&!Array.isArray(value)?value as RecordValue:{};
}

export function permittedManagerHelper(value:unknown) {
  const input=record(value);
  return Object.keys(input).every(key=>taskInputFields.has(key))&&input.subagent_type===helperType&&
    (input.run_in_background===undefined||input.run_in_background===false)&&
    typeof input.prompt==='string'&&input.prompt.trim().length>0&&Buffer.byteLength(input.prompt)<=8192&&
    typeof input.description==='string'&&input.description.length>0&&Buffer.byteLength(input.description)<=160;
}

interface HelperCall {
  tool:string;
  task?:string;
  commandDigest:string;
  usage?:number;
  completed?:boolean;
  resultDigest?:string;
  read?:string;
}

const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
export const nativeHelperTool=(name:unknown)=>name==='Task'||name==='Agent';

export class ManagerHelperTurn {
  private readonly calls:HelperCall[]=[];
  private pending?:HelperCall;

  constructor(private readonly session:string,private readonly input:string,private readonly model?:string) {}

  accept(row:RecordValue,declareRead?:(id:string,tool:string,args:unknown,child:string)=>void): boolean {
    if(row.session_id!==this.session)throw Error('Helper frame changed session');
    if(row.user_message_uuid!==undefined&&row.user_message_uuid!==this.input)throw Error('Helper frame changed original input');
    if(row.parent_tool_use_id){
      const active=this.pending;
      if(!active?.task||active.completed||row.parent_tool_use_id!==active.tool)
        throw Error('Unexpected child frame');
      const message=record(row.message), event=record(row.event);
      const failure=structuredProviderFailure(row);
      if(failure)throw new StructuredTurnError(failure,'helper-provider-failure');
      if(row.error||message.error)throw new StructuredTurnError('protocol','helper-error');
      if(row.type==='assistant'&&message.model!==this.model)throw Error('Unexpected helper model');
      if(row.type==='stream_event'&&event.type==='message_start'&&record(event.message).model!==this.model)
        throw Error('Unexpected helper model');
      if(row.type==='assistant')for(const item of this.blocks(row)){
        if(item.type!=='tool_use')continue;
        if(active.read||item.name!==helperReadTool||typeof item.id!=='string'||!declareRead)
          throw Error('Helper read was not authorized');
        declareRead(item.id,helperReadTool,item.input,active.tool);
        active.read=item.id;
      }
      if(row.type==='user')for(const item of this.blocks(row)){
        if(item.type==='tool_result'&&(item.tool_use_id!==active.read||item.is_error===true))
          throw Error('Helper read failed or changed identity');
      }
      if(!['assistant','user','stream_event'].includes(String(row.type)))throw Error('Unexpected child frame');
      return true;
    }
    if(this.pending&&row.type==='stream_event'){
      const event=record(row.event), block=record(event.content_block);
      if(event.type==='content_block_start'&&block.type==='tool_use'&&block.name===fileOutputTool)
        throw new StructuredTurnError('protocol','artifact-before-helper-drain');
    }
    if(row.type==='system'&&row.subtype==='task_progress'){
      if(!this.pending?.task||row.task_id!==this.pending.task||row.tool_use_id!==this.pending.tool||
          record(row.usage).tool_uses!==1)throw Error('Unexpected helper progress');
      return true;
    }
    if(row.type==='assistant'&&!row.parent_tool_use_id) {
      const tools=this.blocks(row).filter(item=>item.type==='tool_use');
      if(tools.some(item=>item.name===fileOutputTool) &&
          (this.pending||tools.some(item=>nativeHelperTool(item.name))))
        throw new StructuredTurnError('protocol','artifact-before-helper-drain');
      for(const item of tools){
        if(!nativeHelperTool(item.name))continue;
        if(this.pending||typeof item.id!=='string'||this.calls.some(call=>call.tool===item.id)||!permittedManagerHelper(item.input))
          throw Error('Helper invocation was not admitted');
        this.pending={tool:item.id,commandDigest:digest(String(record(item.input).prompt))};
        this.calls.push(this.pending);
      }
      return false;
    }
    if(row.type==='system'&&(row.subtype==='task_started'||row.subtype==='task_notification')){
      const pending=this.pending;
      if(!pending||row.tool_use_id!==pending.tool||typeof row.task_id!=='string'||!row.task_id)
        throw Error('Helper lifecycle does not match the original call');
      if(row.subtype==='task_started'){
        if(pending.task||row.is_backgrounded!==false||row.spawn_depth!==1||row.subagent_type!==helperType)
          throw Error('Helper is not the foreground one-off');
        pending.task=row.task_id;
      }else{
        const usage=record(row.usage);
        if(pending.task!==row.task_id||pending.completed||row.status!=='completed'||usage.tool_uses!==(pending.read?1:0)||
          typeof usage.total_tokens!=='number'||!Number.isSafeInteger(usage.total_tokens)||usage.total_tokens<0)
          throw Error('Helper did not safely complete');
        pending.completed=true;
        pending.usage=usage.total_tokens;
      }
      return true;
    }
    if(row.type==='user'){
      for(const item of this.blocks(row)){
        if(item.type!=='tool_result'||!this.calls.some(call=>call.tool===item.tool_use_id))continue;
        const active=this.pending;
        if(!active?.completed||item.tool_use_id!==active.tool||item.is_error!==false&&item.is_error!==undefined||
          item.content===undefined||Buffer.byteLength(JSON.stringify(item.content))>32768)
          throw Error('Helper result does not close the admitted call');
        active.resultDigest=digest(JSON.stringify(item.content));
        this.pending=undefined;
      }
    }
    return false;
  }

  seal() {
    if(this.pending)throw Error('Original helper has not drained');
    return this.calls.map(({tool,task,commandDigest,usage,resultDigest,read})=>({tool,task,commandDigest,usage,resultDigest,...(read?{read}:{})}));
  }

  private blocks(row:RecordValue) {
    const content=record(row.message).content;
    return Array.isArray(content)?content.map(record):[];
  }
}
