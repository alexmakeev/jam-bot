import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { observe } from "../src/review-supervisor.js";
import { tmpdir } from "node:os";
import { enrolledVsemuMailbox, scopedVsemuProviderMailbox } from "../src/role-harness.js";
import {
	confirmClosedVsemuReceipt,
	exactNativeTerminalSubmission,
	nativeFollowupReceipt,
	mailboxReceipt,
	nativeMailboxBodies,
	nativeTerminalPasteDisplayed,
	nativeTerminalPasteEnabled,
} from "../src/native-teammate.js";

test("native mailbox binds the sender and payload within each complete frame", () => {
	const greeting = "Another Claude session sent a message:\n";
	const frame = (sender: string, output: string) =>
		'<teammate-message teammate_id="' + sender + '" color="blue">\n' + output + "\n</teammate-message>";
	const architect = frame("architect-integration", '{"type":"idle_notification"}');
	const manager = frame("manager-1", "original-challenge");
	assert.deepEqual(nativeMailboxBodies(greeting+architect+"\n\n"+manager,"manager-1"),["original-challenge"]);
	assert.deepEqual(nativeMailboxBodies(greeting+frame("manager-1","other")+"\n"+frame("manager-2","original-challenge"),"manager-1"),["other"]);
	assert.deepEqual(nativeMailboxBodies(greeting+frame("manager-2","prefix\n"+manager),"manager-1"),[]);
	assert.deepEqual(nativeMailboxBodies(greeting+manager+"\n"+manager,"manager-1"),["original-challenge","original-challenge"]);
	assert.deepEqual(nativeMailboxBodies(greeting+manager+"unframed","manager-1"),[]);
	assert.deepEqual(nativeMailboxBodies(greeting+'<agent-message from="manager-1">\nlegacy\n</agent-message>',"manager-1"),["legacy"]);
});

test("actual native coalesced framing permits the fixed harness notice only", async () => {
	const {framing,participant} = JSON.parse(await readFile(new URL("../../test/fixtures/native-2.1.325-mailbox.json", import.meta.url),"utf8"));
	const wire = framing.replace("<PAYLOAD>","exact challenge").replace("<PAYLOAD>","idle preview");
	assert.deepEqual(nativeMailboxBodies(wire,participant),["exact challenge","idle preview"]);
	assert.deepEqual(nativeMailboxBodies(wire,"other-manager"),[]);
	assert.deepEqual(nativeMailboxBodies(wire+"\nadditional content",participant),[]);
	assert.deepEqual(nativeMailboxBodies(wire.replace("\nexact challenge\n","\nnot the original challenge\n"),participant),["not the original challenge","idle preview"]);
});

test("browser mailbox requires the original successful send in one exact machine-generated lead copy",async t=>{
	const config=await mkdtemp(join(tmpdir(),"jam-browser-mailbox-"));
	t.after(()=>rm(config,{recursive:true,force:true}));
	const cwd="/fixture/lead", session="native-session", name="integrator-41-fixture";
	const challenge="exact-challenge", agentType="jam-integrator-workspace-v1", handle="original-member";
	const base={sessionId:session,cwd};
	const prefix=join(config,"projects","-fixture-lead",session);
	const subagent=join(prefix,"subagents","agent-"+handle);
	await mkdir(join(prefix,"subagents"),{recursive:true});
	await writeFile(subagent+".meta.json",JSON.stringify({
		name,teamName:"session-"+session.slice(0,8),taskKind:"in_process_teammate",
		customAgentType:agentType,spawnedAgentType:agentType,
	}));
	const body=challenge+"\nPASS\nBrowser proof: "+"a".repeat(64);
	const message='Another Claude session sent a message:\n<agent-message from="'+name+'">\n'+body+'\n</agent-message>';
	const row=(type:string,content:unknown,fields={})=>({...base,...fields,type,message:{content}});
	const spawn=row("assistant",[{type:"tool_use",id:"spawn",name:"Agent",
		input:{name,subagent_type:agentType,prompt:"Check "+challenge}}]);
	const spawnResult=row("user",[{type:"tool_result",tool_use_id:"spawn",content:"agent_id: "+handle}]);
	const send=row("assistant",[{type:"tool_use",id:"only-send",name:"SendMessage",input:{to:"main",message:body}}],{agentId:handle});
	const sent=(success:boolean,actor=handle)=>row("user",[{type:"tool_result",tool_use_id:"only-send",
		is_error:!success,content:JSON.stringify({success})}],{agentId:actor});
	const copy=(value=message,fields:Record<string,unknown>={isMeta:true})=>row("user",value,fields);
	const write=(path:string,rows:unknown[])=>writeFile(path,rows.map(value=>JSON.stringify(value)).join("\n")+"\n");
	const leads=(...copies:unknown[])=>write(prefix+".jsonl",[spawn,spawn,spawnResult,...copies]);
	const workers=(...ack:unknown[])=>write(subagent+".jsonl",[send,send,...ack]);
	const inspect=(verifiedSend:"browser"|"vsemu-provider"="browser")=>
		mailboxReceipt({config,cwd,session,name,agentType,challenge,verifiedSend});

	await workers(sent(true));
	await leads(copy());
	assert.equal((await inspect())?.output,body.slice(challenge.length+1));
	assert.equal((await inspect("vsemu-provider"))?.output,body.slice(challenge.length+1));
	for (const forged of [
		copy(message,{isMeta:false}),copy(message,{isMeta:true,cwd:"/other"}),
		copy(message,{isMeta:true,agentId:"other"}),copy(message,{isMeta:true,sessionId:"stale"}),
		copy(message.replace(name,"other-actor")),copy(message.replace("PASS","FAIL")),
		copy(message+"\n\n"+"x".repeat(639)),copy(body),
	]) {
		await leads(forged);
		assert.equal(await inspect(),undefined);
		assert.equal(await inspect("vsemu-provider"),undefined);
	}
	await leads(copy(),copy());
	await assert.rejects(inspect(),/Ambiguous native browser mailbox delivery/);
	await assert.rejects(inspect("vsemu-provider"),/Ambiguous native Vsemu provider mailbox delivery/);
	await leads(copy());
	await workers(sent(false));
	await assert.rejects(inspect(),/did not succeed/);
	await assert.rejects(inspect("vsemu-provider"),/did not succeed/);
	await workers(sent(true,"wrong-handle"));
	assert.equal(await inspect(),undefined);
	assert.equal(await inspect("vsemu-provider"),undefined);
	await workers(sent(true));
	await write(prefix+".jsonl",[{...spawn,cwd:"/other-actor"},spawnResult,copy()]);
	assert.equal(await inspect("vsemu-provider"),undefined);
});

test("verified Vsemu mailbox is confined to its installed native provider roles", () => {
	const topic={repoId:1448506403,repository:"alexmakeev/vsemu-ru",installation:20,cwd:"/fixture",
		continuous:{server:"fixture",app:1,account:2,installation:20,repoId:1448506403,
			repository:"alexmakeev/vsemu-ru",generation:2,targetBranch:"main" as const,defaultClass:"development" as const}};
	const vsemuMailbox = enrolledVsemuMailbox(topic);
	assert.deepEqual(vsemuMailbox,{repoId:topic.repoId,repository:topic.repository});
	for (const role of ["architect","assignment","developer","designer","integrator","consultant"] as const)
		assert.equal(scopedVsemuProviderMailbox({role,vsemuMailbox}),true);
	assert.equal(enrolledVsemuMailbox({...topic,continuous:undefined}),undefined);
	assert.equal(enrolledVsemuMailbox({...topic,repository:"owner/control"}),undefined);
	assert.throws(()=>scopedVsemuProviderMailbox({role:"architect",
		vsemuMailbox:{repoId:999,repository:topic.repository}}),/Invalid.*scope/);
	assert.equal(scopedVsemuProviderMailbox({role:"architect",vsemuMailbox}),true);
	assert.throws(()=>scopedVsemuProviderMailbox({role:"developer",vsemuMailbox,structured:true}),
		/Invalid.*scope/);
});

test("ordinary scoped Vsemu role observes the pinned native reply without a workspace grant", {skip:process.platform !== "linux"}, async t => {
	const root = await mkdtemp(join(tmpdir(), "jam-vsemu-role-receipt-"));
	t.after(() => rm(root, {recursive:true,force:true}));
	const fixturePath = new URL("../../test/fixtures/native-2.1.325-mailbox.json", import.meta.url);
	const {verifiedProviderTrailer:trailer} = JSON.parse(await readFile(fixturePath,"utf8"));
	assert.equal(Buffer.byteLength(trailer),641);
	assert.equal(createHash("sha256").update(trailer).digest("hex"),"4a0e699f6c841436cbc586878c215da95fce4b1553ed604f8f1dc205b8f68ae3");
	const session = "775b37ab-e266-48b8-99c9-11ca0453539c";
	const challenge = "9efb6152-4950-42ff-8672-2d0e8b964cbd";
	const cwd = "/fixture/lead", config = root, issue = 8, role = "assignment";
	const name = role+"-"+issue+"-"+challenge.slice(0,6), agentType = "jam-assignment", handle = "member";
	const prefix = join(config,"projects","-fixture-lead",session);
	const worker = join(prefix,"subagents","agent-"+handle);
	await mkdir(join(prefix,"subagents"),{recursive:true});
	await writeFile(worker+".meta.json",JSON.stringify({name,teamName:"session-"+session.slice(0,8),
		taskKind:"in_process_teammate",customAgentType:agentType,spawnedAgentType:agentType}));
	const output = "A".repeat(8023-challenge.length-1);
	const body = challenge+"\n"+output;
	const wire = 'Another Claude session sent a message:\n<agent-message from="'+name+'">\n'+body+'\n</agent-message>'+trailer;
	const row = (type:string,content:unknown,fields={}) => ({sessionId:session,cwd,type,message:{content},...fields});
	const spawn = row("assistant",[{type:"tool_use",name:"Agent",id:"spawn",input:{name,subagent_type:agentType,prompt:challenge}}]);
	const spawned = row("user",[{type:"tool_result",tool_use_id:"spawn",content:"agent_id: "+handle}]);
	const send = row("assistant",[{type:"tool_use",name:"SendMessage",id:"send",input:{to:"main",message:body}}],{agentId:handle});
	const ack = row("user",[{type:"tool_result",tool_use_id:"send",content:JSON.stringify({success:true})}],{agentId:handle});
	const write = (path:string, ...records:unknown[]) => writeFile(path,records.map(value=>JSON.stringify(value)).join("\n")+"\n");
	const leadLog = prefix+".jsonl", workerLog = worker+".jsonl";
	const match = row("user",wire,{isMeta:true});
	await write(leadLog,spawn,spawned,match);
	await write(workerLog,send,ack);
	const state = join(root,"fixture");
	const signal = AbortSignal.timeout(10000);
	const job = {state,cwd,session,role,issue,signal,input:"Original stage scope",
		vsemuMailbox:{repository:"alexmakeev/vsemu-ru",repoId:1448506403}} as const;
	const attempt = {challenge,startedAt:Date.parse("2026-11-30T21:50:33Z"),endedAt:Date.parse("2026-11-30T21:51:34Z")} as const;
	assert.deepEqual(await observe({...job,vsemuMailbox:undefined},attempt,config),{receipt:undefined});
	const observed = await observe(job,attempt,config);
	assert.equal(observed.receipt?.output,output);
	const query = {config,cwd,session,name,agentType,challenge,verifiedSend:"vsemu-provider"} as const;
	const prior = observed.receipt!;
	for (const rejected of [
		row("user",wire,{isMeta:false}),row("user",wire,{isMeta:true,sessionId:"wrong"}),
		row("user",wire.replace(trailer,trailer.slice(0,-1)+"?"),{isMeta:true}),
		row("user",wire.replace(output,output.slice(0,4000)),{isMeta:true}),
	]) {
		await write(leadLog,spawn,spawned,rejected);
		await assert.rejects(confirmClosedVsemuReceipt(query,prior,attempt.startedAt,signal),/output changed/);
	}
	await write(leadLog,spawn,spawned,match,match);
	await assert.rejects(confirmClosedVsemuReceipt(query,prior,attempt.startedAt,signal),/Ambiguous native/);
	await write(leadLog,spawn,spawned,match);
	await appendFile(workerLog,JSON.stringify(row("user",[{type:"tool_result",tool_use_id:"send",content:'{"success":false}'}],{agentId:handle}))+"\n");
	await assert.rejects(confirmClosedVsemuReceipt(query,prior,attempt.startedAt,signal),/did not succeed/);
	const failureAt = "2026-11-30T21:51:33Z";
	const failed = row("assistant",[],{timestamp:failureAt,agentId:handle,isApiErrorMessage:true,error:"authentication_failed"});
	await write(workerLog,send,ack,{...failed,timestamp:"2026-11-30T21:50:32Z"});
	assert.equal((await confirmClosedVsemuReceipt(query,prior,attempt.startedAt,signal)).output,output);
	const later = {timestamp:"2026-11-30T21:51:55Z"};
	await write(leadLog,spawn,spawned,match,
		{...row("assistant",[],later),isApiErrorMessage:true,error:"authentication_failed"},
		{...row("system",[],later),subtype:"model_refusal_no_fallback"});
	assert.equal((await observe(job,attempt,config)).receipt?.output.length,output.length);
	await write(leadLog,spawn,spawned,match);
	await write(workerLog,send,ack,failed);
	await assert.rejects(confirmClosedVsemuReceipt(query,prior,attempt.startedAt,signal),/authentication failed/);
	await write(workerLog,send,ack,{...row("system",[],{timestamp:failureAt,agentId:handle}),subtype:"model_refusal_no_fallback"});
	await assert.rejects(confirmClosedVsemuReceipt(query,prior,attempt.startedAt,signal),/model refused/);
	await assert.rejects(confirmClosedVsemuReceipt(query,prior,attempt.startedAt,AbortSignal.abort(Error("caller abort"))),/caller abort/);
});

test("terminal submission waits for active bracketed paste and evidence of the staged buffer", () => {
	assert.equal(nativeTerminalPasteEnabled("console"), false);
	assert.equal(nativeTerminalPasteEnabled("\x1b[?2004l\x1b[?2004h"), true);
	assert.equal(nativeTerminalPasteEnabled("\x1b[?2004h\x1b[?2004l"), false);
	assert.equal(
		nativeTerminalPasteDisplayed("\x1b[32mactive-token\x1b[0m", "active-token"),
		true,
	);
	assert.equal(
		nativeTerminalPasteDisplayed("[Pasted text #1 +40 lines]", "active-token"),
		true,
	);
	assert.equal(
		nativeTerminalPasteDisplayed("[Pasted files]", "active-token"),
		false,
	);
});

test("a collapsed terminal paste must retain the exact assignment under its native wrapper", () => {
	const prompt = "JAM dispatch token. " + "Approved scope ".repeat(120);
	const wrap = (input: string, id = "a893") =>
		'\n\n<pasted_content id="a893">\n' +
		input +
		'\n</pasted_content id="' +
		id +
		'">\n';
	assert.equal(exactNativeTerminalSubmission(prompt, prompt), true);
	assert.equal(exactNativeTerminalSubmission(wrap(prompt), prompt), true);
	const compact = wrap(prompt).trim();
	assert.equal(exactNativeTerminalSubmission(compact, prompt), false);
	assert.equal(exactNativeTerminalSubmission(compact, prompt, true), true);
	assert.equal(
		exactNativeTerminalSubmission(compact + "\n", prompt, true),
		false,
	);
	assert.equal(
		exactNativeTerminalSubmission(wrap(prompt, "f000").trim(), prompt, true),
		false,
	);
	assert.equal(
		exactNativeTerminalSubmission(wrap(prompt, "f000"), prompt),
		false,
	);
	assert.equal(
		exactNativeTerminalSubmission(wrap(prompt.slice(0, -2)), prompt),
		false,
	);
	assert.equal(
		exactNativeTerminalSubmission(wrap(prompt) + "another turn", prompt),
		false,
	);
});

test("a native follow-up requires a submitted turn, successful dispatch, the original member and its delivered reply", async (t) => {
	const config = await mkdtemp(join(tmpdir(), "jam-roster-"));
	t.after(() => rm(config, { recursive: true, force: true }));
	const cwd = "/fixture/lead",
		session = "native-session",
		name = "manager",
		handle = "original-member",
		agentType = "test-manager";
	const lead = { sessionId: session, cwd, timestamp: "2026-11-18T16:55:50Z" };
	const member = {
		...lead,
		agentId: handle,
		timestamp: "2026-11-18T16:55:52Z",
	};
	const initial = {
		config,
		cwd,
		session,
		name,
		agentType,
		challenge: "original",
		expected: "original",
	};
	const team = "session-" + session.slice(0, 8);
	const prefix = join(config, "projects", "-fixture-lead", session);
	const memberDir = join(prefix, "subagents");
	await mkdir(memberDir, { recursive: true });
	await writeFile(
		join(memberDir, "agent-" + handle + ".meta.json"),
		JSON.stringify({
			name,
			teamName: team,
			taskKind: "in_process_teammate",
			customAgentType: agentType,
			spawnedAgentType: agentType,
		}),
	);
	const request = "Echo followup";
	const prompt = "Send this exact request to manager: " + request;
	const result = (id: string, success = true) => ({
		type: "tool_result",
		tool_use_id: id,
		content: [{ type: "text", text: JSON.stringify({ success }) }],
	});
	const send = (id: string, to: string, message: string) => ({
		type: "tool_use",
		name: "SendMessage",
		id,
		input: { to, message },
	});
	const envelope = (actor: string, message: string) =>
		'Another Claude session sent a message:\n<agent-message from="' +
		actor +
		'">\n' +
		message +
		"\n</agent-message>\n";
	const row = (author: typeof lead, type: string, content: unknown) => ({
		...author,
		type,
		message: { content },
	});
	const originalLead = [
		row(lead, "assistant", [
			{
				type: "tool_use",
				name: "Agent",
				id: "spawn",
				input: { name, subagent_type: agentType, prompt: "Echo original" },
			},
		]),
		row(lead, "user", [
			{
				type: "tool_result",
				tool_use_id: "spawn",
				content: "agent_id: " + handle,
			},
		]),
		row(lead, "user", envelope(name, "original")),
	];
	const originalMember = [
		row(member, "assistant", [send("reply-first", "main", "original")]),
	];
	const followupBody = "followup\nSecond work product";
	const submitted = row(lead, "user", prompt);
	const dispatch = row(lead, "assistant", [
		send("dispatch", "manager", request),
	]);
	const confirmed = row(lead, "user", [result("dispatch")]);
	const delivered = row(lead, "user", envelope(name, followupBody));
	const memberTurn = [
		row(
			member,
			"user",
			'<teammate-message teammate_id="team-lead" summary="Echo request">\n' +
				request +
				"\n</teammate-message>",
		),
		row(member, "assistant", [send("reply", "main", followupBody)]),
		row(member, "user", [result("reply")]),
	];
	const leadTurn = [submitted, dispatch, confirmed, delivered];
	const persist = async (nextLead: unknown[], nextMember: unknown[]) => {
		await Promise.all([
			writeFile(
				prefix + ".jsonl",
				[...originalLead, ...nextLead]
					.map((record) => JSON.stringify(record))
					.join("\n") + "\n",
			),
			writeFile(
				join(memberDir, "agent-" + handle + ".jsonl"),
				[...originalMember, ...nextMember]
					.map((record) => JSON.stringify(record))
					.join("\n") + "\n",
			),
		]);
	};
	const query = { initial, handle, prompt, request, challenge: "followup" };
	await persist(leadTurn, memberTurn);
	assert.deepEqual(await nativeFollowupReceipt(query), {
		handle,
		nativeMember: name + "@" + team,
		dispatchId: "dispatch",
		replyId: "reply",
		output: "Second work product",
	});
	const alternate =
		'Another Claude session sent a message:\n<teammate-message teammate_id="manager" color="blue" summary="completed">\n' +
		followupBody +
		"\n</teammate-message>";
	await persist(
		[...leadTurn.slice(0, 3), row(lead, "user", alternate)],
		memberTurn,
	);
	assert.equal(
		(await nativeFollowupReceipt(query))?.output,
		"Second work product",
	);
	await persist(
		[
			...leadTurn.slice(0, 3),
			row(
				lead,
				"user",
				alternate.replace('teammate_id="manager"', 'teammate_id="manager-2"'),
			),
		],
		memberTurn,
	);
	assert.equal(await nativeFollowupReceipt(query), undefined);
	await persist(
		[
			submitted,
			dispatch,
			confirmed,
			{ ...row(lead, "user", "Runtime system reminder"), isMeta: true },
			delivered,
		],
		memberTurn,
	);
	assert.equal(
		(await nativeFollowupReceipt(query))?.output,
		"Second work product",
	);
	assert.equal(
		await nativeFollowupReceipt({ ...query, handle: "different-member" }),
		undefined,
	);

	await persist(leadTurn.slice(1), memberTurn);
	assert.equal(await nativeFollowupReceipt(query), undefined);
	await persist([submitted, confirmed, dispatch, delivered], memberTurn);
	assert.equal(await nativeFollowupReceipt(query), undefined);
	await persist(
		[
			...leadTurn.slice(0, 3),
			row(lead, "user", envelope("different-manager", followupBody)),
		],
		memberTurn,
	);
	assert.equal(await nativeFollowupReceipt(query), undefined);
	await persist(
		leadTurn,
		memberTurn.map((record) => ({ ...record, agentId: "different-member" })),
	);
	assert.equal(await nativeFollowupReceipt(query), undefined);
	await persist(
		[
			submitted,
			dispatch,
			row(lead, "user", [result("dispatch", false)]),
			delivered,
		],
		memberTurn,
	);
	await assert.rejects(nativeFollowupReceipt(query), /did not succeed/);
	await persist(
		[
			submitted,
			dispatch,
			row(lead, "assistant", [send("duplicate", name, request)]),
			confirmed,
			delivered,
		],
		memberTurn,
	);
	await assert.rejects(nativeFollowupReceipt(query), /Ambiguous/);
	await persist(
		[
			...leadTurn,
			row(lead, "assistant", [
				{ type: "tool_use", name: "Agent", id: "extra-spawn" },
			]),
		],
		memberTurn,
	);
	await assert.rejects(nativeFollowupReceipt(query), /one native roster spawn/);
	await persist([...leadTurn, submitted], memberTurn);
	await assert.rejects(nativeFollowupReceipt(query), /Duplicate/);
	await persist(leadTurn, [
		...memberTurn,
		{ ...member, type: "assistant", message: { stop_reason: "refusal" } },
	]);
	await assert.rejects(nativeFollowupReceipt(query), /refused/);

	const originalTurn = [submitted, dispatch, confirmed];
	const subsequentTurn = row(lead, "user", "Work for a different manager.");
	const concurrentQuery = { ...query, allowLaterDelivery: true };
	const nativeDelivery = { ...delivered, isMeta: true };
	await persist([...originalTurn, subsequentTurn, delivered], memberTurn);
	assert.equal(await nativeFollowupReceipt(concurrentQuery), undefined);
	await persist([...originalTurn, subsequentTurn, nativeDelivery], memberTurn);
	assert.equal(await nativeFollowupReceipt(query), undefined);
	assert.equal(
		(await nativeFollowupReceipt(concurrentQuery))?.replyId,
		"reply",
	);
	const pastedPrompt =
		'\n\n<pasted_content id="a893">\n' +
		prompt +
		'\n</pasted_content id="a893">\n';
	await persist(
		[
			row(lead, "user", pastedPrompt),
			dispatch,
			confirmed,
			subsequentTurn,
			nativeDelivery,
		],
		memberTurn,
	);
	assert.equal(
		(await nativeFollowupReceipt(concurrentQuery))?.replyId,
		"reply",
	);
	await persist(
		[
			row(
				lead,
				"user",
				pastedPrompt.replace(
					"</pasted_content",
					"unapproved\n</pasted_content",
				),
			),
			dispatch,
			confirmed,
			subsequentTurn,
			nativeDelivery,
		],
		memberTurn,
	);
	assert.equal(await nativeFollowupReceipt(concurrentQuery), undefined);
	const preview = envelope(
		name,
		JSON.stringify({
			type: "idle_notification",
			from: name,
			result: followupBody,
		}),
	);
	for (const nonDelivery of [
		envelope("different-manager", followupBody),
		envelope(name, followupBody + " "),
		preview,
	]) {
		await persist(
			[
				...originalTurn,
				subsequentTurn,
				{ ...row(lead, "user", nonDelivery), isMeta: true },
			],
			memberTurn,
		);
		assert.equal(await nativeFollowupReceipt(concurrentQuery), undefined);
	}
	await persist(
		[submitted, dispatch, subsequentTurn, confirmed, nativeDelivery],
		memberTurn,
	);
	assert.equal(await nativeFollowupReceipt(concurrentQuery), undefined);
	await persist(
		[...originalTurn, subsequentTurn, nativeDelivery, nativeDelivery],
		memberTurn,
	);
	await assert.rejects(nativeFollowupReceipt(concurrentQuery), /Ambiguous/);
	const leadRefusal = {
		...lead,
		type: "assistant",
		message: { stop_reason: "refusal" },
	};
	await persist(
		[...originalTurn, subsequentTurn, leadRefusal, nativeDelivery],
		memberTurn,
	);
	await assert.rejects(nativeFollowupReceipt(concurrentQuery), /refused/);
});
