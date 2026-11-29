import { recheckNativeVerdict, recheckNativeVerdictDecision } from "../src/native-persistent-lead.js";
import { IntegrationQueue } from "../src/integration-queue.js";
import { approvalDigest } from "../src/task-approval.js";
import type { BatchVerdictSubject } from "../src/native-verdict.js";
import { randomUUID } from "node:crypto";
import { Journal } from "../src/intake-journal.js";
import { NativeArtifactReports, type NativeReportOwner } from "../src/native-artifact-report.js";
import { NativeWorkerWaits } from "../src/native-worker-wait.js";
import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SharedWorkspace } from "../src/shared-workspace.js";
import { bindWorkspace, workspaceDigest } from "../src/workspace-binding.js";

test("shared MCP grants a one-use read only to the authenticated member and current revision", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "jam-shared-admission-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "admission.sqlite");
	const workspace = new SharedWorkspace(path, true);
	t.after(() => workspace.close());
	const session = "topic-generation";
	const cwd = "/fixture/lead",
		agentType = "fixture-member";
	const native = join(root, "projects", "-fixture-lead", session);
	const transcript = native + ".jsonl";
	await mkdir(join(native, "subagents"), { recursive: true });
	const spawn = ["a", "b"].flatMap((name) => [
		{
			type: "assistant",
			sessionId: session,
			message: {
				content: [
					{
						type: "tool_use",
						name: "Agent",
						id: "spawn-" + name,
						input: { name, subagent_type: agentType, prompt: "boot-" + name },
					},
				],
			},
		},
		{
			type: "user",
			sessionId: session,
			message: {
				content: [
					{
						type: "tool_result",
						tool_use_id: "spawn-" + name,
						content: "agent_id: native-" + name,
					},
				],
			},
		},
		{
			type: "user",
			sessionId: session,
			message: {
				content:
					'Another Claude session sent a message:\n<agent-message from="' +
					name +
					'">\nboot-' +
					name +
					"\n</agent-message>",
			},
		},
	]);
	await writeFile(
		transcript,
		spawn.map((row) => JSON.stringify(row)).join("\n") + "\n",
	);
	for (const name of ["a", "b"]) {
		const file = join(native, "subagents", "agent-native-" + name);
		await writeFile(
			file + ".meta.json",
			JSON.stringify({
				name,
				teamName: "session-" + session.slice(0, 8),
				taskKind: "in_process_teammate",
				customAgentType: agentType,
				spawnedAgentType: agentType,
			}),
		);
		await writeFile(
			file + ".jsonl",
			JSON.stringify({
				type: "assistant",
				cwd,
				agentId: "native-" + name,
				sessionId: session,
				message: {
					content: [
						{
							type: "tool_use",
							id: "reply-" + name,
							name: "SendMessage",
							input: { to: "main", message: "boot-" + name },
						},
					],
				},
			}) + "\n",
		);
		assert.equal(
			await workspace.enroll({
				config: root,
				cwd,
				session,
				name,
				agentType,
				challenge: "boot-" + name,
				expected: "boot-" + name,
			}),
			"native-" + name,
		);
	}
	const client = new Client({ name: "native-protocol-fixture", version: "1" });
	t.after(() => client.close());
	await client.connect(
		new StdioClientTransport({
			command: process.execPath,
			args: [
				new URL("../src/workspace-mcp.js", import.meta.url).pathname,
				"--shared",
				path,
				session,
				join(root, "catalog.json"),
			],
			stderr: "ignore",
		}),
	);

	const a = await setup("a", "first", "a");
	const b = await setup("b", "second", "b");
	async function setup(member: string, id: string, revision: string, report?: {journal:string;owner:NativeReportOwner}, evidence?: string) {
		const repository = join(root, id),
			specifications = join(repository, "specs");
		await mkdir(specifications, { recursive: true });
		await writeFile(join(repository, "value.txt"), "marker-" + revision);
		const manifest = evidence ? join(evidence, "manifests", id + ".json") : join(root, id + ".json");
		if (evidence) {
			await writeFile(join(repository, "value.ts"), "export const value = 1;");
			await writeFile(join(specifications, "index.json"), "{\"entries\":[]}");
		}
		const pin = await bindWorkspace(
			manifest,
			{
				version: 1,
				identity: {
					revision: revision.repeat(40),
					specifications: revision.repeat(64),
				},
				roots: { repository, specifications },
			},
			{ session, member, challenge: id },
			evidence ? join(evidence, "reads", id + ".jsonl") : join(root, id + ".jsonl"),
		);
		const prompt = "submit " + id,
			request = "read " + id,
			turn = "prompt-" + id,
			handle = "native-" + member;
		assert.throws(
			() =>
				workspace.prepare({
					id,
					session,
					handle: "unverified",
					member,
					manifest,
					digest: pin,
					transcript,
					promptDigest: workspaceDigest(prompt),
					requestDigest: workspaceDigest(request),
				}),
			/no enrolled native member/,
		);
		workspace.prepare({
			id,
			session,
			handle,
			member,
			manifest,
			digest: pin,
			transcript,
			promptDigest: workspaceDigest(prompt),
			requestDigest: workspaceDigest(request),
			...(report ? { report, attemptCwd:cwd } : {}),
		});
		return {
			id,
			request,
			prompt,
			pin,
			handle,
			turn,
			rows: [
				{
					type: "user",
					sessionId: session,
					promptId: turn,
					message: {
						content:
							member === "b"
								? `<pasted_content id="abcd">\n${prompt}\n</pasted_content id="abcd">`
								: prompt,
					},
				},
				{
					type: "assistant",
					sessionId: session,
					message: {
						content: [
							{
								type: "tool_use",
								id: "send-" + id,
								name: "SendMessage",
								input: { to: member, message: request },
							},
						],
					},
				},
				{
					type: "user",
					sessionId: session,
					promptId: turn,
					message: {
						content: [
							{
								type: "tool_result",
								tool_use_id: "send-" + id,
								content: '{"success":true}',
							},
						],
					},
				},
			],
		};
	}
	await client.listTools();
	assert.deepEqual(
		JSON.parse(await readFile(join(root, "catalog.json"), "utf8")),
		{
			session,
			tools: ["workspace_list", "workspace_read", "workspace_search"],
		},
	);
	const arguments_ = { root: "repository", path: "value.txt" };
	const authorize = (
		scope: typeof a,
		id: string,
		actor = scope.handle,
		prompt = scope.turn,
	) =>
		workspace.admit({
			session_id: session,
			agent_id: actor,
			prompt_id: prompt,
			tool_use_id: "toolu_" + id,
			tool_name: "mcp__jam_workspace__workspace_read",
			tool_input: arguments_,
		});
	const read = (id: string, input = arguments_) =>
		client.callTool({
			name: "workspace_read",
			arguments: input,
			_meta: { "claudecode/toolUseId": "toolu_" + id },
		});
	await writeFile(
		transcript,
		[...a.rows, ...b.rows].map((row) => JSON.stringify(row)).join("\n") + "\n",
	);
	assert.equal((await read("none")).isError, true);
	assert.equal(
		(
			await client.callTool({
				name: "workspace_read",
				arguments: { ...arguments_, "claudecode/toolUseId": "toolu_correct_a" },
			})
		).isError,
		true,
	);
	assert.equal(await authorize(a, "wrong_actor", b.handle), false);
	assert.equal(await authorize(a, "lead", ""), false);
	assert.equal(await authorize(a, "correct_a"), true);
	assert.equal(await authorize(b, "correct_b"), true);
	assert.equal(
		(await read("correct_a", { ...arguments_, path: "../second/value.txt" }))
			.isError,
		true,
	);
	assert.match(JSON.stringify(await read("correct_a")), /marker-a/);
	assert.match(JSON.stringify(await read("correct_b")), /marker-b/);
	assert.deepEqual(
		[...workspace.usedCalls(a.id, session, a.handle)],
		["toolu_correct_a"],
	);
	assert.deepEqual([...workspace.usedCalls(a.id, session, b.handle)], []);
	assert.equal((await read("correct_a")).isError, true);
	assert.equal(await authorize(a, "correct_a"), false);

	assert.equal(await authorize(a, "outstanding"), true);
	assert.equal(await authorize(a, "stale"), true);
	const claim = workspace.take(
		"toolu_outstanding",
		session,
		"workspace_read",
		arguments_,
	);
	assert.throws(() => workspace.retire(a.id), /have not drained/);
	assert.equal((await read("stale")).isError, true);
	assert.equal(await authorize(a, "new_call_during_retirement"), false);
	await assert.rejects(setup("a", "third", "c"), /readers have not drained/);
	claim.finish();
	const recovered = new SharedWorkspace(path);
	try {
		recovered.retire(a.id);
	} finally {
		recovered.close();
	}
	const next = await setup("a", "third", "c");
	await writeFile(
		transcript,
		[...a.rows, ...b.rows, ...next.rows]
			.map((row) => JSON.stringify(row))
			.join("\n") + "\n",
	);
	assert.equal(await authorize(next, "old_turn", next.handle, a.turn), false);
	assert.equal(await authorize(next, "new_turn"), true);
	assert.match(JSON.stringify(await read("new_turn")), /marker-c/);
	await workspace.retire(next.id);
	const journalPath = join(root,"intake.sqlite");
	const journal = new Journal(journalPath);
	t.after(() => journal.db.close());
	const delivery = randomUUID(), challenge = randomUUID();
	const owner:NativeReportOwner={ generation:session, handle:next.handle, intent:{
		delivery,challenge,issue:4,role:"developer",revision:"d".repeat(40),
		inputDigest:workspaceDigest("input"),approvalDigest:workspaceDigest("approved"),
		files:["value.txt"],
	}};
	journal.db.prepare("INSERT INTO intake(delivery,issue,action,title,body,state,workerState) VALUES(?,4,'task','','','received','pending')").run(delivery);
	assert.equal(journal.nextWorker(()=>true,()=>true)?.delivery,delivery);
	new NativeWorkerWaits(journal.db).park(owner.intent);
	const reports=new NativeArtifactReports(journal.db,true);
	reports.enroll(owner);
	const submitter=await setup("a",challenge,"d",{journal:journalPath,owner});
	await writeFile(transcript,[...a.rows,...b.rows,...next.rows,...submitter.rows].map(row=>JSON.stringify(row)).join("\n")+"\n");
	const memberFile=join(native,"subagents","agent-"+submitter.handle+".jsonl");
	const inbound=JSON.stringify({sessionId:session,agentId:submitter.handle,cwd,type:"user",
		message:{content:'<teammate-message teammate_id="team-lead">\n'+submitter.request+'\n</teammate-message>'}});
	await appendFile(memberFile,inbound+"\n");
	const reporter=new Client({name:"artifact-fixture",version:"1"});
	t.after(()=>reporter.close());
	await reporter.connect(new StdioClientTransport({
		command:process.execPath,
		args:[new URL("../src/workspace-mcp.js",import.meta.url).pathname,"--shared",path,session,join(root,"report-catalog.json"),"durable-report"],
		stderr:"ignore",
	}));
	assert.ok((await reporter.listTools()).tools.some(tool=>tool.name==="workspace_submit"));
	const output=JSON.stringify({files:[{path:"value.txt",content:"proposed text"}]});
	const submit=(id:string,args={output,attempt:challenge})=>reporter.callTool({name:"workspace_submit",arguments:args,_meta:{"claudecode/toolUseId":"toolu_"+id}});
	const grant=(id:string, args={output,attempt:challenge}, agent=next.handle, prompt=submitter.turn)=>workspace.admit({
		session_id:session,agent_id:agent,prompt_id:prompt,tool_use_id:"toolu_"+id,
		tool_name:"mcp__jam_workspace__workspace_submit",tool_input:args,
	});
	assert.equal(await grant("outside",undefined,b.handle,b.turn),false);
	assert.equal(await grant("old",{output,attempt:randomUUID()},next.handle,next.turn),false);
	const readArgs={root:"repository",path:"value.txt",attempt:challenge};
	const scopedRead=(id:string)=>reporter.callTool({name:"workspace_read",arguments:readArgs,_meta:{"claudecode/toolUseId":"toolu_"+id}});
	const permitRead=(id:string)=>workspace.admit({session_id:session,agent_id:next.handle,prompt_id:submitter.turn,
		tool_use_id:"toolu_"+id,tool_name:"mcp__jam_workspace__workspace_read",tool_input:readArgs});
	const earlier=await readFile(transcript,"utf8");
	const memberContents=await readFile(memberFile,"utf8");
	await writeFile(transcript,earlier.trimEnd().split("\n").slice(0,-1).join("\n")+"\n");
	const outboundPending=permitRead("queued_outbound");
	assert.equal((await scopedRead("queued_outbound")).isError,true);
	await delay(100);
	await writeFile(transcript,earlier);
	assert.equal(await outboundPending,true);
	assert.match(JSON.stringify(await scopedRead("queued_outbound")),/marker-d/);
	await writeFile(memberFile,memberContents.replace(inbound+"\n",""));
	const inboundPending=permitRead("queued_inbound");
	await delay(100);
	await appendFile(memberFile,inbound+"\n");
	assert.equal(await inboundPending,true);
	assert.match(JSON.stringify(await scopedRead("queued_inbound")),/marker-d/);
	const wrong={output:JSON.stringify({files:[{path:"other.txt",content:"wrong"}]}),attempt:challenge};
	assert.equal(await grant("wrong",wrong),true);
	assert.equal((await submit("wrong",wrong)).isError,true);
	assert.equal(reports.read(owner),undefined);
	assert.equal(await grant("correct",undefined,next.handle,b.turn),true);
	assert.match(JSON.stringify(await submit("correct")), new RegExp(workspaceDigest(output)));
	assert.deepEqual(reports.read(owner),{body:output,digest:workspaceDigest(output),accepted:false});
	assert.equal(await readFile(join(root,challenge,"value.txt"),"utf8"),"marker-d");
	assert.equal((await submit("correct")).isError,true);
	await writeFile(memberFile,memberContents.replace(inbound+"\n",""));
	const retiredPending=permitRead("retired_pending");
	await delay(100);
	workspace.retire(challenge);
	await appendFile(memberFile,inbound+"\n");
	assert.equal(await retiredPending,false);
	assert.equal((await scopedRead("retired_pending")).isError,true);

	const captured: {role:"assignment"|"architect";coordinatorCopy:null|{row:number;isMeta:null;matchingActorFrames:number;exactCopies:number;afterNextPromptRow:number}}[] =
		JSON.parse(await readFile(new URL("../../test/fixtures/native-2.1.325-role-report-shapes.json", import.meta.url), "utf8"));
	for (const shape of captured) {
		const controlAttempt = randomUUID(), controlDelivery = randomUUID();
		const file = join(root,shape.role+".sqlite");
		const controlJournal = new Journal(file);
		t.after(() => controlJournal.db.close());
		const control:NativeReportOwner = { ...owner, intent:{...owner.intent,role:shape.role,
			challenge:controlAttempt,delivery:controlDelivery} };
		controlJournal.db.prepare("INSERT INTO intake(delivery,issue,action,title,body,state,workerState) VALUES(?,4,'task','','','received','pending')").run(controlDelivery);
		assert.equal(controlJournal.nextWorker(()=>true,()=>true)?.delivery,controlDelivery);
		const controlWaits = new NativeWorkerWaits(controlJournal.db);
		controlWaits.park(control.intent);
		const ledger = new NativeArtifactReports(controlJournal.db,true);
		ledger.enroll(control);
		const scope = await setup("a",controlAttempt,"d",{journal:file,owner:control});
		const text = shape.role === "architect" ? "Decision: Keep the approved behavior.\n# Specification" : "Prepare the approved RED/GREEN handoff.";
		const args = { output:text, attempt:controlAttempt };
		const rows:object[] = [...scope.rows];
		if (shape.coordinatorCopy) {
			assert.equal(shape.coordinatorCopy.isMeta,null);
			assert.equal(shape.coordinatorCopy.exactCopies,1);
			assert.ok(shape.coordinatorCopy.row > shape.coordinatorCopy.afterNextPromptRow);
			const frame = (body:string) => '<teammate-message teammate_id="a">\n'+body+'\n</teammate-message>';
			rows.push({type:"user",sessionId:session,promptId:"peer",message:{content:"Next original prompt"}},
				{type:"user",sessionId:session,message:{content:"Another Claude session sent a message:\n"+frame(controlAttempt+"\n"+text)+"\n"+frame("Other update")}});
		}
		await writeFile(transcript,rows.map(row=>JSON.stringify(row)).join("\n")+"\n");
		await writeFile(memberFile,JSON.stringify({sessionId:session,agentId:scope.handle,cwd,type:"user",
			message:{content:'<teammate-message teammate_id="team-lead">\n'+scope.request+'\n</teammate-message>'}})+"\n");
		const admit = (id:string, actor=scope.handle) => workspace.admit({
			session_id:session,agent_id:actor,prompt_id:scope.turn,tool_use_id:"toolu_"+id,
			tool_name:"mcp__jam_workspace__workspace_submit",tool_input:args,
		});
		assert.equal(ledger.read(control),undefined);
		assert.equal(controlWaits.waiting()[0]?.ready,false);
		assert.equal(await admit("helper_"+shape.role,b.handle),false);
		assert.equal(await admit("control_"+shape.role),true);
		assert.match(JSON.stringify(await submit("control_"+shape.role,args)),new RegExp(workspaceDigest(text)));
		assert.equal((await submit("control_"+shape.role,args)).isError,true);
		const restarted = new Journal(file);
		try {
			const recovered = new NativeArtifactReports(restarted.db);
			assert.equal(recovered.read(control)?.body,text);
			assert.throws(()=>recovered.report(control,text+" changed"),/original report/);
			recovered.accept(control,workspaceDigest(text));
			const waits = new NativeWorkerWaits(restarted.db);
			waits.recordVerifiedReply(control.intent);
			assert.equal(waits.resume(control.intent),true);
			assert.equal(waits.resume(control.intent),false);
		} finally { restarted.db.close(); }
		workspace.retire(controlAttempt);
		assert.equal(await admit("retired_"+shape.role),false);
	}
	const recoveredState = join(root, "verdict-state");
	await mkdir(recoveredState, { recursive: true });
	const batchFile = join(recoveredState, "intake.sqlite");
	const batchJournal = new Journal(batchFile);
	t.after(() => batchJournal.db.close());
	const batchTopic = { repoId: 8, installation: 9, repository: "fixture/work", cwd };
	batchJournal.start(batchTopic);
	const queue = new IntegrationQueue(batchJournal.db);
	const members = [7, 8].map(issue => {
		const task = { delivery: randomUUID(), issue, title: "Approved", body: "Outcome",
			action: "task" as const, nativeVerdicts: true as const, actorId: 1, actorLogin: "owner",
			authorId: 1, authorLogin: "owner", approvalSource: "typed" as const, typeId: 2 };
		batchJournal.enqueue(task);
		batchJournal.db.prepare("UPDATE intake SET state='received',workerState='complete',lockVerified=1 WHERE issue=?").run(issue);
		const head = { issue, branch: "fixture-" + issue, sha: String(issue).repeat(40) };
		queue.ready(head);
		return { ...head, delivery: task.delivery, approval: approvalDigest(task, 8, 9) };
	});
	const batchAttempt = randomUUID();
	const verdict: BatchVerdictSubject = {
		version: 1, kind: "batch-verdict", repoId: 8, installation: 9, repository: batchTopic.repository,
		batch: queue.claim()!.id, members, base: "f".repeat(40), expected: "",
		revision: "d".repeat(40), round: 0, evidence: "1".repeat(64), workspace: "2".repeat(64),
	};
	const batchOwner: NativeReportOwner = { verdict, challenge: batchAttempt, generation: session, handle: next.handle };
	const batchLedger = new NativeArtifactReports(batchJournal.db, true);
	batchLedger.enroll(batchOwner);
	const directory = join(recoveredState, "shared-native-leads", session);
	await mkdir(join(directory, "manifests"), { recursive: true });
	await mkdir(join(directory, "reads"), { recursive: true });
	await mkdir(join(recoveredState, "native-persistent-dispatches"), { recursive: true });
	await symlink(path, join(directory, "workspace.sqlite"));
	await symlink(join(root, "report-catalog.json"), join(directory, "workspace-catalog.json"));
	const scope = await setup("a", batchAttempt, "d", { journal: batchFile, owner: batchOwner }, directory);
	await writeFile(transcript, [...spawn, ...scope.rows].map(row => JSON.stringify({ ...row, cwd })).join("\n") + "\n");
	await writeFile(memberFile, JSON.stringify({ sessionId: session, agentId: scope.handle, cwd, type: "user",
		message: { content: '<teammate-message teammate_id="team-lead">\n' + scope.request + '\n</teammate-message>' } }) + "\n");
	const report = async (id: string, output: string, actor = scope.handle) => {
		const args = { attempt: batchAttempt, output };
		const granted = await workspace.admit({ session_id: session, agent_id: actor, prompt_id: scope.turn,
			tool_use_id: "toolu_" + id, tool_name: "mcp__jam_workspace__workspace_submit", tool_input: args });
		return granted ? submit(id, args) : undefined;
	};
	const original = { version: 4, issue: 7, initial: {
		config: root, cwd, session, name: "a", agentType, challenge: "boot-a",
	}, handle: scope.handle, prompt: scope.prompt, request: scope.request,
		challenge: batchAttempt, workspacePin: scope.pin, reportOwner: batchOwner, durableReports: true };
	const originalPath = join(recoveredState, "native-persistent-dispatches", batchAttempt + ".json");
	await writeFile(originalPath, JSON.stringify(original));
	assert.equal(await report("batch_wrong_actor", "PASS\nRead the source.", b.handle), undefined);
	assert.equal((await report("batch_bad_shape", "PASSish"))?.isError, true);
	assert.equal(batchLedger.read(batchOwner), undefined);
	const pass = "PASS\nFixture checked both heads.";
	const noReads = await report("batch_no_reads", pass);
	assert.equal(noReads?.isError, true);
	assert.match(JSON.stringify(noReads), /source file.*index\.json.*same attempt/);
	assert.equal(batchLedger.read(batchOwner), undefined);

	const proof = { attempt: batchAttempt, digest: workspaceDigest(pass), subject: verdict };
	const call = async (name: "list" | "read", id: string, rootName: string, file: string, range = {}) => {
		const args = { attempt: batchAttempt, root: rootName, path: file, ...range };
		assert.equal(await workspace.admit({ session_id: session, agent_id: scope.handle, prompt_id: scope.turn,
			tool_use_id: id, tool_name: "mcp__jam_workspace__workspace_" + name, tool_input: args }), true);
		const result = await reporter.callTool({ name: "workspace_" + name, arguments: args, _meta: { "claudecode/toolUseId": id } });
		assert.equal(result.isError, undefined);
		return {id, args, result};
	};
	const receive = async ({id, args, result}: Awaited<ReturnType<typeof call>>) => {
		await appendFile(memberFile, JSON.stringify({ sessionId: session, agentId: scope.handle, cwd, type: "assistant",
			message: { content: [{ type: "tool_use", id, name: "mcp__jam_workspace__workspace_read", input: args }] } }) + "\n");
		await appendFile(memberFile, JSON.stringify({ sessionId: session, agentId: scope.handle, cwd, type: "user",
			message: { content: [{ type: "tool_result", tool_use_id: id, content: result.content }] } }) + "\n");
	};
	const source = await call("read", "toolu_verdict_repository", "repository", "value.ts");
	await receive(source);
	await call("list", "toolu_verdict_list", "specifications", "");
	await call("read", "toolu_verdict_empty", "specifications", "index.json", {offset: 1000});
	const wrongIdentities = [
		{ binding: { session, member: "a", challenge: "other" }, identity: { revision: "d".repeat(40), specifications: "d".repeat(64) } },
		{ binding: { session, member: "a", challenge: batchAttempt }, identity: { revision: "d".repeat(40), specifications: "e".repeat(64) } },
	];
	for (const other of wrongIdentities)
		await appendFile(join(directory, "reads", batchAttempt + ".jsonl"),
			JSON.stringify({ ...other, operation: "read", root: "specifications", path: "index.json", bytes: 12 }) + "\n");
	const missingIndex = await report("batch_missing_index", pass);
	assert.equal(missingIndex?.isError, true);
	assert.match(JSON.stringify(missingIndex), /workspace_read to read index\.json from the specifications root.*same attempt/);
	assert.doesNotMatch(JSON.stringify(missingIndex), /source file/);
	assert.equal(batchLedger.read(batchOwner), undefined);
	const index = await call("read", "toolu_verdict_specifications", "specifications", "index.json");
	const delayedIndex = await report("batch_delayed_index", pass);
	assert.equal(delayedIndex?.isError, true);
	assert.match(JSON.stringify(delayedIndex), /read index\.json.*same attempt/);
	assert.equal(batchLedger.read(batchOwner), undefined);
	await receive(index);
	await writeFile(originalPath, JSON.stringify({ ...original, reportOwner: { ...batchOwner, challenge: randomUUID() } }));
	const mismatchedAttempt = await report("batch_wrong_original_attempt", pass);
	assert.equal(mismatchedAttempt?.isError, true);
	assert.doesNotMatch(JSON.stringify(mismatchedAttempt), /Verdict not recorded/);
	assert.equal(batchLedger.read(batchOwner), undefined);
	await writeFile(originalPath, JSON.stringify(original));
	assert.match(JSON.stringify(await report("batch_exact", pass)), new RegExp(workspaceDigest(pass)));
	assert.equal(batchLedger.read(batchOwner)?.body, pass);

	assert.equal(await recheckNativeVerdict(recoveredState, proof), pass);
	assert.equal(batchLedger.read(batchOwner)?.accepted, true);
	assert.equal(await recheckNativeVerdict(recoveredState, proof), pass);
	await writeFile(join(directory, "reads", batchAttempt + ".jsonl"), "unavailable audit");
	assert.match(JSON.stringify(await report("batch_repeated", pass)), new RegExp(workspaceDigest(pass)));
	assert.equal((await report("batch_conflict", "FAIL\nConflicting verdict."))?.isError, true);
	assert.throws(() => batchLedger.assertClear([8]), /unresolved original/);
	workspace.retire(batchAttempt);

	const blockedAttempt = randomUUID();
	const blockedOwner = { ...batchOwner, challenge: blockedAttempt };
	batchLedger.enroll(blockedOwner);
	const blocked = await setup("a", blockedAttempt, "d", { journal: batchFile, owner: blockedOwner }, directory);
	await writeFile(transcript, [...spawn, ...blocked.rows].map(row => JSON.stringify({ ...row, cwd })).join("\n") + "\n");
	await writeFile(memberFile, JSON.stringify({ sessionId: session, agentId: blocked.handle, cwd, type: "user",
		message: { content: '<teammate-message teammate_id="team-lead">\n' + blocked.request + '\n</teammate-message>' } }) + "\n");
	await writeFile(join(recoveredState, "native-persistent-dispatches", blockedAttempt + ".json"),
		JSON.stringify({ ...original, challenge: blockedAttempt, workspacePin: blocked.pin,
			prompt: blocked.prompt, request: blocked.request, reportOwner: blockedOwner }));
	const message = "Blocked: the pinned specification cannot be read.";
	const args = { attempt: blockedAttempt, output: message };
	assert.equal(await workspace.admit({ session_id: session, agent_id: blocked.handle, prompt_id: blocked.turn,
		tool_use_id: "toolu_verdict_blocked", tool_name: "mcp__jam_workspace__workspace_submit", tool_input: args }), true);
	assert.equal((await submit("verdict_blocked", args)).isError, undefined);
	assert.equal(batchLedger.read(blockedOwner)?.body, message);
	await assert.rejects(recheckNativeVerdict(recoveredState, { attempt: blockedAttempt, digest: workspaceDigest(message), subject: verdict }),
		/independent source and specification/);
	assert.equal(batchLedger.read(blockedOwner)?.accepted, false);
	workspace.retire(blockedAttempt);

	const typedAttempt = randomUUID();
	const typedOwner = { ...batchOwner, challenge: typedAttempt, typedOutcomes: true as const };
	batchLedger.enroll(typedOwner);
	const typed = await setup("a", typedAttempt, "d", { journal: batchFile, owner: typedOwner }, directory);
	await writeFile(transcript, [...spawn, ...typed.rows].map(row => JSON.stringify({ ...row, cwd })).join("\n") + "\n");
	await writeFile(memberFile, JSON.stringify({ sessionId: session, agentId: typed.handle, cwd, type: "user",
		message: { content: '<teammate-message teammate_id="team-lead">\n' + typed.request + '\n</teammate-message>' } }) + "\n");
	await writeFile(join(recoveredState, "native-persistent-dispatches", typedAttempt + ".json"),
		JSON.stringify({ ...original, challenge: typedAttempt, workspacePin: typed.pin,
			prompt: typed.prompt, request: typed.request, reportOwner: typedOwner }));
	const attemptSubmit = async (id: string, args: {attempt: typeof typedAttempt; output: string; outcome?: object}) => {
		assert.equal(await workspace.admit({ session_id: session, agent_id: typed.handle, prompt_id: typed.turn,
			tool_use_id: "toolu_" + id, tool_name: "mcp__jam_workspace__workspace_submit", tool_input: args }), true);
		return submit(id, args);
	};
	const prose = { attempt: typedAttempt, output: "PASS\nA misleading recommendation." };
	assert.equal((await attemptSubmit("typed_prose", prose)).isError, true);
	const early = await attemptSubmit("typed_missing_reads", { ...prose, outcome: {kind: "verdict", verdict: "pass"} });
	assert.equal(early.isError, true);
	assert.match(JSON.stringify(early), /source file.*index\.json/);
	assert.equal(batchLedger.read(typedOwner), undefined);
	const control = { ...prose, outcome: { kind: "blocked" } };
	assert.equal((await attemptSubmit("typed_control", control)).isError, undefined);
	const received = batchLedger.read(typedOwner);
	assert.deepEqual(received?.outcome, { kind: "blocked" });
	assert.equal(await recheckNativeVerdictDecision(recoveredState, {
		attempt: typedAttempt, digest: received!.digest, subject: verdict,
	}, "pass"), false);
	assert.equal((await attemptSubmit("typed_control_replay", control)).isError, undefined);
	assert.equal((await attemptSubmit("typed_control_conflict", { ...control, output: "Different evidence." })).isError, true);
	assert.throws(() => batchLedger.read(typedOwner), /held/);

});
