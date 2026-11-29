import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { projectStructuredWorkspace, StructuredWorkspaceTurn } from "../src/structured-workspace.js";

test("projected tools preserve exact scope, tool identity and bound result evidence", async t => {
	const directory = await realpath(await mkdtemp(join(tmpdir(), "jam-structured-workspace-")));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const repo = join(directory, "original"), specs = join(directory, "specification");
	await mkdir(repo);
	await mkdir(specs);
	await writeFile(join(repo, "one.ts"), "allowed own secret-marker");
	await writeFile(join(repo, "two.ts"), "forbidden sibling secret-marker");
	const originalIndex=JSON.stringify({repository:"test/test",entries:[
		{issue:1,title:"selected card specification index",specifications:[]},
		{issue:2,title:"forbidden sibling specification",specifications:[]},
	]});
	await writeFile(join(specs,"index.json"),originalIndex);
	const base = {
		version: 1, identity: { revision: "revision", specifications: createHash("sha256").update(originalIndex).digest("hex") },
		roots: { repository: repo, specifications: specs },
	} as const;
	const selection = { repository: ["one.ts"], specifications: ["index.json"] };
	const source = "allowed own secret-marker";
	const oid = createHash("sha1").update("blob "+Buffer.byteLength(source)+"\0"+source).digest("hex");
	const manifest = await projectStructuredWorkspace(directory, base, 1, selection, {"one.ts":oid});
	assert.notEqual(manifest.identity.specifications,base.identity.specifications);
	await writeFile(join(specs,"index.json"),originalIndex+" ");
	await assert.rejects(projectStructuredWorkspace(directory,base,1,selection,{"one.ts":oid}), /index digest changed/);
	await writeFile(join(specs,"index.json"),originalIndex);
	await assert.rejects(() => projectStructuredWorkspace(directory, base, 1, selection, {"one.ts":"a".repeat(40)}), /blob changed/);
	const signal = new AbortController().signal;
	const turn = new StructuredWorkspaceTurn("first", manifest, true);
	const invoke = async (input: string, op: string, args: object) => {
		turn.declare(input, "mcp__jam_workspace__" + op, args);
		return turn.invoke(input, op, args, signal);
	};
	const listing = await invoke("1", "workspace_list", { root: "repository" });
	assert.ok("entries" in listing && listing.entries.map(item => item.name).join() === "one.ts");
	const search = await invoke("2", "workspace_search", { root: "repository", query: "secret-marker" });
	assert.ok("matches" in search && search.matches.map(item => item.path).join() === "one.ts");
	const single = await invoke("file-search","workspace_search",{root:"repository",path:"one.ts",query:"secret-marker"});
	assert.ok("matches" in single && single.matches.map(item=>item.path).join()==="one.ts");
	const empty = await invoke("file-no-match","workspace_search",{root:"repository",path:"one.ts",query:"no match"});
	assert.ok("matches" in empty && empty.matches.length===0);
	await invoke("3", "workspace_read", { root: "repository", path: "one.ts" });
	const index = await invoke("4", "workspace_read", { root: "specifications", path: "index.json" });
	assert.ok("text" in index && index.text.includes("selected card") && !index.text.includes("forbidden sibling"));
	assert.match(turn.seal(), /^[a-f0-9]{64}$/);
	await assert.rejects(() => turn.invoke("3", "workspace_read", { root: "repository", path: "one.ts" }, signal), /authority/);
	const absent = new StructuredWorkspaceTurn("absent", manifest, false, ["new-output.ts"]);
	absent.declare("empty", "mcp__jam_workspace__workspace_read", {root: "repository", path: "new-output.ts"});
	const missing = await absent.invoke("empty", "workspace_read", {root: "repository", path: "new-output.ts"}, signal);
	assert.ok("exists" in missing && !missing.exists && "bytes" in missing && missing.bytes === 0);
	assert.equal(absent.evidence().sourceRead, false);
	const absArgs={root:"repository",path:"new-output.ts",query:"anything"};
	absent.declare("missing-search","mcp__jam_workspace__workspace_search",absArgs);
	const absentSearch=await absent.invoke("missing-search","workspace_search",absArgs,signal);
	assert.ok("exists" in absentSearch && !absentSearch.exists && "matches" in absentSearch && !absentSearch.matches.length);
	assert.match(absent.seal(), /^[a-f0-9]{64}$/);
	const sibling = new StructuredWorkspaceTurn("second", manifest);
	const privateArgs = { root: "repository", path: "two.ts" };
	sibling.declare("1", "mcp__jam_workspace__workspace_read", privateArgs);
	await assert.rejects(() => sibling.invoke("1", "workspace_read", privateArgs, signal));
	assert.throws(() => sibling.seal(), /did not finish/);
	const siblingSearch=new StructuredWorkspaceTurn("sibling-search",manifest);
	const ungranted={...privateArgs,query:"secret-marker"};
	siblingSearch.declare("outside-file","mcp__jam_workspace__workspace_search",ungranted);
	await assert.rejects(siblingSearch.invoke("outside-file","workspace_search",ungranted,signal));
	assert.throws(() => siblingSearch.seal(), /did not finish/);
	const substituted = new StructuredWorkspaceTurn("third", manifest);
	substituted.declare("2", "mcp__jam_workspace__workspace_read", { root: "repository", path: "one.ts" });
	await assert.rejects(() => substituted.invoke("2", "workspace_read", privateArgs, signal), /authority/);
	const prior = new StructuredWorkspaceTurn("fourth", manifest);
	prior.declare("3", "mcp__jam_workspace__workspace_list", { root: "repository" });
	assert.throws(() => prior.seal(), /did not finish/);
});

test("an ordinary preserve-UI inspection sealed against the immutable original web tree", async t => {
	const directory = await realpath(await mkdtemp(join(tmpdir(), "jam-structured-ui-")));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const repository = join(directory, "repository");
	const specifications = join(directory, "specifications");
	await mkdir(join(repository, "web"), { recursive: true });
	await mkdir(specifications);
	const html = "<output>calculator display</output>";
	await writeFile(join(repository, "web", "index.html"), html);
	await writeFile(join(repository, "web", "sibling.html"), "unapproved sibling draft");
	const originalIndex=JSON.stringify({repository:"test/test",entries:[]});
	await writeFile(join(specifications,"index.json"),originalIndex);
	const source = {
		version: 1, identity: { revision: "revision", specifications: createHash("sha256").update(originalIndex).digest("hex") },
		roots: { repository, specifications },
	} as const;
	const original = await projectStructuredWorkspace(directory, source, 1, {
		repository: [], specifications: ["index.json"],
	});
	const signal = new AbortController().signal;
	const args = {root:"repository",path:"web",query:"calculator display"};
	assert.deepEqual(original.readable,[{root:"specifications",path:"index.json"}]);
	const missed = new StructuredWorkspaceTurn("missing-original", original);
	missed.declare("search", "mcp__jam_workspace__workspace_search", args);
	await assert.rejects(() => missed.invoke("search", "workspace_search", args, signal), {code:"ENOENT"});
	assert.throws(() => missed.seal(), /did not finish/);

	const sha = createHash("sha1").update("blob "+Buffer.byteLength(html)+"\0"+html).digest("hex");
	const scope = {repository:["web/index.html"],specifications:["index.json"]};
	const workspace = await projectStructuredWorkspace(directory, source, 1, scope, {"web/index.html":sha});
	assert.deepEqual(workspace.readable,[
		{root:"repository",path:"web/index.html"},
		{root:"specifications",path:"index.json"},
	]);
	const turn = new StructuredWorkspaceTurn("approved-ui", workspace, true);
	turn.declare("search","mcp__jam_workspace__workspace_search",args);
	const result = await turn.invoke("search","workspace_search",args,signal);
	assert.ok("matches" in result && result.matches.map(match => match.path).join() === "web/index.html");
	assert.equal(turn.evidence().sourceRead,false);
	const sourceArgs = {root:"repository",path:"web/index.html"};
	const indexArgs = {root:"specifications",path:"index.json"};
	turn.declare("source","mcp__jam_workspace__workspace_read",sourceArgs);
	turn.declare("spec","mcp__jam_workspace__workspace_read",indexArgs);
	await turn.invoke("source","workspace_read",sourceArgs,signal);
	await turn.invoke("spec","workspace_read",indexArgs,signal);
	assert.match(turn.seal(), /^[a-f0-9]{64}$/);

	const sibling = new StructuredWorkspaceTurn("sibling", workspace);
	const siblingArgs = {root:"repository",path:"web/sibling.html"};
	sibling.declare("deny","mcp__jam_workspace__workspace_read",siblingArgs);
	await assert.rejects(() => sibling.invoke("deny","workspace_read",siblingArgs,signal));
	assert.throws(() => sibling.seal(), /did not finish/);
	await writeFile(join(repository,"web","index.html"), "changed ui");
	await assert.rejects(() => projectStructuredWorkspace(directory, source, 1, scope, {"web/index.html":sha}), /blob changed/);
});

test("an explicit original optional absence is typed without source credit and cannot shadow actual bytes", async t => {
	const directory=await realpath(await mkdtemp(join(tmpdir(),"jam-structured-optional-")));
	t.after(()=>rm(directory,{recursive:true,force:true}));
	const repository=join(directory,"repository"), specifications=join(directory,"specifications");
	await mkdir(repository);
	await mkdir(specifications);
	const original = {version:1,identity:{revision:"revision",specifications:"specification"},roots:{repository,specifications}} as const;
	const projection=await projectStructuredWorkspace(directory,original,1,
		{repository:["README.md"],specifications:[]},{},["README.md"]);
	const turn=new StructuredWorkspaceTurn("absent",projection,false,["README.md"]);
	const args={root:"repository",path:"README.md"};
	turn.declare("missing","mcp__jam_workspace__workspace_read",args);
	const answer=await turn.invoke("missing","workspace_read",args,new AbortController().signal);
	assert.ok("exists" in answer && answer.exists===false && "bytes" in answer && answer.bytes===0);
	assert.equal(turn.evidence().sourceRead,false);
	assert.match(turn.seal(),/^[a-f0-9]{64}$/);
	await writeFile(join(repository,"README.md"),"unexpected later content");
	await assert.rejects(projectStructuredWorkspace(directory,original,1,
		{repository:["README.md"],specifications:[]},{},["README.md"]), /no longer has verified absence/);
});

test("listing an approved new output directory seals without exposing existing siblings", async t => {
	const directory = await realpath(await mkdtemp(join(tmpdir(), "jam-structured-output-")));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const repository = join(directory, "source");
	const specifications = join(directory, "specifications");
	await mkdir(join(repository, "test"), { recursive: true });
	await mkdir(specifications);
	await writeFile(join(repository, "test", "existing.test.ts"), "outside the scoped grant");
	const index = JSON.stringify({ repository: "test/test", entries: [] });
	await writeFile(join(specifications, "index.json"), index);
	const original = {
		version: 1,
		identity: { revision: "original", specifications: createHash("sha256").update(index).digest("hex") },
		roots: { repository, specifications },
	} as const;
	const file = "test/new-output.test.ts";
	const writable = [file];
	const grant = { repository: writable, specifications: ["index.json"] };
	const projected = await projectStructuredWorkspace(directory, original, 1, grant, {}, writable, writable);
	const turn = new StructuredWorkspaceTurn("new-output", projected, false, writable);
	const signal = new AbortController().signal;
	const cmd = async (id: string, name: string, args: object) => {
		turn.declare(id, "mcp__jam_workspace__" + name, args);
		return turn.invoke(id, name, args, signal);
	};
	const listed = await cmd("list", "workspace_list", { root: "repository", path: "test", limit: 200 });
	assert.ok("entries" in listed && listed.entries.length === 0);
	const searched = await cmd("search", "workspace_search", { root: "repository", path: "test", query: "outside" });
	assert.ok("matches" in searched && searched.matches.length === 0);
	const absent = await cmd("read", "workspace_read", { root: "repository", path: file });
	assert.ok("exists" in absent && !absent.exists);
	assert.match(turn.seal(), /^[a-f0-9]{64}$/);
	const wrong = new StructuredWorkspaceTurn("outside", projected, false, writable);
	const args = { root: "repository", path: "test/existing.test.ts" };
	wrong.declare("outside", "mcp__jam_workspace__workspace_read", args);
	await assert.rejects(wrong.invoke("outside", "workspace_read", args, signal), /ENOENT/);
	assert.throws(() => wrong.seal(), /did not finish/);
});

test("child reads are single-use, bounded to an approved output, and never count as parent review", async t => {
  const directory=await realpath(await mkdtemp(join(tmpdir(),"jam-child-workspace-")));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const repository=join(directory,"repo"),specifications=join(directory,"spec");
  await Promise.all([mkdir(repository),mkdir(specifications)]);
  await writeFile(join(repository,"a.ts"),"export const value=7;");
  await writeFile(join(repository,"context.ts"),"export const context=1;");
  const manifest={version:1 as const,identity:{revision:"a".repeat(40),specifications:"b".repeat(64)},roots:{repository,specifications}};
  const turn=new StructuredWorkspaceTurn("original",manifest,true,["a.ts"]);
  const read={root:"repository",path:"a.ts",limit:100};
  const tool="mcp__jam_workspace__workspace_read";
  for(const args of [{...read,path:"context.ts"},{...read,root:"specifications"},{...read,limit:8193},{...read,limit:undefined}])
    assert.throws(()=>turn.declare("bad",tool,args,"parent"),/outside the approved bounded source/);
  turn.declare("child",tool,read,"parent");
  assert.match((await turn.invoke("child","workspace_read",read,new AbortController().signal) as {text:string}).text,/value=7/);
  assert.equal(turn.evidence().sourceRead,false);
  assert.equal(turn.evidence().memberCalls,0);
  await assert.rejects(turn.invoke("child","workspace_read",read,new AbortController().signal),/lacks original authority/);
  assert.throws(()=>turn.seal(),/did not finish/);
});
