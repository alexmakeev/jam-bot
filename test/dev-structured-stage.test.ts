import assert from "node:assert/strict";
import test from "node:test";
import { devStageMatches, ownDevStructuredTopic, configuredDevStage } from "../src/dev-structured-stage.js";
import { structuredDigest } from "../src/structured-ledger.js";
import { approvalFromEvent } from "../src/task-approval.js";
import type { Intake } from "../src/intake-journal.js";

test("Dev manager stage matches only the enrolled route and original human grant", async () => {
  const topic={repository:"alexmakeev/jam-bot",repoId:1456661011,installation:181780749,cwd:"/fixture"};
  assert.ok(ownDevStructuredTopic(topic));
  assert.ok(!ownDevStructuredTopic({...topic,installation:184211961}));
  assert.ok(!ownDevStructuredTopic({...topic,repository:"alexmakeev/jam-bot-test"}));
  const task = {
    issue: 44, delivery: "original", action: "task", typeId: 1, approvalSource: "typed",
    actorId: 4517420, actorLogin: "alexmakeev", authorId: 4517420, authorLogin: "alexmakeev",
    title: "Do work", body: "Original scope",
  } as Intake;
  const binding={issue:44,delivery:task.delivery,approvalDigest:structuredDigest(JSON.stringify(approvalFromEvent(task))),files:["src/main.ts"]};
  assert.ok(devStageMatches(task,["src/main.ts"],binding));
  assert.ok(!devStageMatches({...task,delivery:"replay"},["src/main.ts"],binding));
  assert.ok(!devStageMatches({...task,body:"different scope"},["src/main.ts"],binding));
  assert.ok(!devStageMatches({...task,actorId:1},["src/main.ts"],binding));
  assert.ok(!devStageMatches(task,["src/unapproved.ts"],binding));
  assert.equal(await configuredDevStage({topic:{...topic,repoId:1},state:"/fixture",journal:undefined as never}),undefined);
});

test("own Dev read context binds the approved write files and rejects protected or ambiguous paths", async () => {
  const {devReadBlobs}=await import("../src/dev-structured-stage.js");
  const oid="a".repeat(40);
  const exact={files:["src/work.ts"],sourceContext:{tree:oid,blobs:{"src/work.ts":oid,"src/related.ts":oid}}};
  assert.deepEqual(devReadBlobs(exact),exact.sourceContext);
  for(const path of [".env","src/../private.ts","src/Work.ts","test/credential.json"]){
    assert.throws(()=>devReadBlobs({...exact,sourceContext:{tree:oid,blobs:{...exact.sourceContext.blobs,[path]:oid}}}),/read scope/);
  }
  assert.throws(()=>devReadBlobs({...exact,sourceContext:{tree:oid,blobs:{"src/related.ts":oid}}}),/read scope/);
});
