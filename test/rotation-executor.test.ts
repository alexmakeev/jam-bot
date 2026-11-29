import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StructuredRoleExecutor } from '../src/structured-role-executor.js';
import { StructuredLedger } from '../src/structured-ledger.js';
import { checkedLeoRotation } from '../src/leo-intake.js';
import type { RoleStage } from '../src/role-harness.js';
import type { ManagerRotationTurn } from '../src/manager-rotation.js';

function response(turn: ManagerRotationTurn, disposition: 'rotate'|'defer' = 'rotate') {
  return [
    { type:'system',subtype:'init',session_id:turn.session,model:'claude-opus-5-5',tools:['StructuredOutput'] },
    { type:'result',subtype:'success',session_id:turn.session,is_error:false,stop_reason:'tool_use',terminal_reason:'completed',
      user_message_uuid:turn.input,user_message_uuids:[turn.input],modelUsage:{'claude-opus-5-5':{}},queued_turn_count:0,
      permission_denials:[],structured_output:{input:turn.input,disposition,reason:'Exact approved checkpoint and measured pressure'} },
  ].map(row=>JSON.stringify(row)).join('\n')+'\n';
}

test('rotation rejects wrong session/input, intake dispositions and late refusal/authentication', () => {
  const turn={input:'original',session:'lead',envelope:'{}'};
  const good=response(turn);
  assert.equal(checkedLeoRotation(good,turn).disposition,'rotate');
  assert.throws(()=>checkedLeoRotation(good,{...turn,session:'wrong'}),/Incorrect original LEO session/);
  assert.throws(()=>checkedLeoRotation(good,{...turn,input:'wrong'}),/not return a verified/);
  assert.throws(()=>checkedLeoRotation(good.replace('"rotate"','"continue"'),turn),/not return a verified/);
  for(const frame of [{stop_reason:'refusal'},{api_error_status:401}]){
    assert.throws(()=>checkedLeoRotation(good+JSON.stringify({type:'system',session_id:turn.session,...frame})+'\n',turn),
      /refused|authentication failed/);
  }
});

for(const outcome of ['rotate','defer','return-without-seal','wrong input','late refusal','revoked approval'] as const){
  test('ordinary manager executor enforces LEO authority: '+outcome, async t=>{
    const root=await realpath(await mkdtemp(join(tmpdir(),'jam-rotation-executor-')));
    t.after(()=>rm(root,{recursive:true,force:true}));
    const repo=join(root,'repo'),spec=join(root,'spec');
    await Promise.all([mkdir(repo),mkdir(spec)]);
    const index=JSON.stringify({repository:'owner/test',entries:[]});
    await writeFile(join(repo,'example.ts'),'export const value=1;');
    await writeFile(join(spec,'index.json'),index);
    const workspaceIdentity={revision:'a'.repeat(40),specifications:createHash('sha256').update(index).digest('hex')};
    const workspaceManifest=join(root,'manifest.json'),directory=join(root,'ledger');
    await writeFile(workspaceManifest,JSON.stringify({version:1,identity:workspaceIdentity,roots:{repository:repo,specifications:spec}}));
    const events:string[]=[];
    let seen:ManagerRotationTurn|undefined;
    let launches=0;
    const executor=new StructuredRoleExecutor(directory,async(name,_prior,owner)=>{
      assert.ok(owner);
      const generation=++launches;
      events.push('launch-'+generation);
      return {...owner,model:'claude-opus-5-5',
        process:{
          async run(input,prompt,_signal,_use,evidence){
            events.push('run-'+generation);
            if(generation===2)assert.match(prompt,/Protected continuity checkpoint.*22222222-2222-4222-8222-222222222222/);
            evidence?.({children:[],helperTokens:0,contextWindow:1_000_000,
              usage:{parentTokens:86522,last:{...owner,actor:name,model:'claude-opus-5-5',message:input,
                input:2,cacheCreated:767,cacheRead:85753,output:8}}});
            return 'completed scoped turn';
          },
          async close(){},
          async drain(){ events.push('drain-'+generation); },
        },
        endpoint:{
          open(){events.push('grant-'+generation);},
          seal(turn){return turn.seal();},
          async close(){events.push('revoke-'+generation);},
        },
      };
    },()=>[],{
      session:()=> 'topic-leo',
      async decide(turn,seal){
        seen=turn;
        events.push('leo');
        let raw=response(turn,outcome==='defer'?'defer':'rotate');
        if(outcome==='wrong input')raw=raw.replaceAll(turn.input,'forged');
        if(outcome==='late refusal')raw+=JSON.stringify({type:'system',session_id:turn.session,stop_reason:'refusal'})+'\n';
        const decision=checkedLeoRotation(raw,turn);
        if(outcome!=='return-without-seal')seal(decision);
        return decision;
      },
    });
    t.after(()=>executor.close());
    const signal=new AbortController().signal;
    const job:RoleStage={role:'developer',state:root,cwd:root,session:'topic-leo',issue:14,input:'First package',
      signal,workspaceManifest,workspaceIdentity,structured:true};
    const scope={issue:14,issueId:765,installation:2,repository:3,delivery:'signed-task',approval:'approval-digest',
      files:['example.ts'],readPaths:[],specificationPaths:[],authorize:async()=>{
        if(seen&&outcome==='revoked approval')throw Error('Original approval revoked');
      }};
    const stage=executor.stage(scope);
    const before=await stage.run(job,'11111111-1111-4111-8111-111111111111');
    const next={...job,input:'Next package'};
    if(outcome==='rotate'){
      const after=await stage.run(next,'22222222-2222-4222-8222-222222222222');
      assert.notEqual(before.developer,after.developer);
      assert.deepEqual(await stage.recover(next,{challenge:'22222222-2222-4222-8222-222222222222'} as never),{receipt:after});
      assert.deepEqual(events,['launch-1','grant-1','run-1','leo','revoke-1','drain-1','launch-2','grant-2','run-2']);
    }else{
      await assert.rejects(stage.run(next,'22222222-2222-4222-8222-222222222222'));
      const recovering=stage.recover(next,{challenge:'22222222-2222-4222-8222-222222222222'} as never);
      if(outcome==='revoked approval')await assert.rejects(recovering,/approval revoked/);
      else assert.deepEqual(await recovering,{});
      assert.deepEqual(events,['launch-1','grant-1','run-1','leo']);
    }
    const saved=JSON.parse(seen!.envelope);
    assert.equal(saved.pressure.issueId,765);
    assert.equal(saved.pressure.parentInputTokens,86522);
    assert.equal(saved.pressure.previousInput,'11111111-1111-4111-8111-111111111111');
    assert.equal(saved.checkpoint.originalInput,'22222222-2222-4222-8222-222222222222');
    assert.equal(saved.checkpoint.approval,'approval-digest');
  });
}

test('a managed receiver cannot reserve work with no durable manager owner', async t=>{
  const directory=await realpath(await mkdtemp(join(tmpdir(),'jam-missing-manager-')));
  const ledger=new StructuredLedger(directory,true);
  t.after(async()=>{ledger.close();await rm(directory,{recursive:true,force:true});});
  assert.throws(()=>ledger.reserve({ actor:'manager-14',input:'input',session:'unknown',generation:'unknown',model:'model',
    repository:3,installation:2,delivery:'signed',issue:14,role:'developer',approval:'approval',revision:'revision',
    prompt:'prompt',scope:[],grant:'grant' }),/no recorded owner/);
});
