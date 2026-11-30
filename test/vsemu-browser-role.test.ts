import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { nativeVsemuBrowserTools } from "../src/native-teammate.js";
import { scopedIntegratorBrowser } from "../src/role-harness.js";
import {
	callVsemuBrowser, verifyVsemuBrowserVerdict, vsemuCandidateBrowserUrl, type VsemuBrowserLease,
} from "../src/vsemu-browser-binding.js";
import { vsemuRepositoryId } from "../src/vsemu-validation.js";

const revision="a".repeat(40);
const artifact={digest:"b".repeat(64),tree:"c".repeat(40)};
function lease(endpoint="http://127.0.0.1:28931/"):VsemuBrowserLease {
	return {endpoint,token:"d".repeat(64),marker:"e".repeat(64),revision,artifact,expiresAt:Date.now()+60_000};
}

test("the normal role harness limits browser access by repository, role, revision and tested artifact",()=>{
	const binding={repoId:vsemuRepositoryId,repository:"alexmakeev/vsemu-ru",revision,artifact,lease:lease()};
	assert.equal(scopedIntegratorBrowser("integrator","trusted-workspace",binding),binding.lease);
	assert.equal(scopedIntegratorBrowser("developer",undefined,undefined),undefined);
	assert.throws(()=>scopedIntegratorBrowser("developer","trusted-workspace",binding),/requires the scoped Vsemu Integrator/);
	assert.throws(()=>scopedIntegratorBrowser("integrator",undefined,binding),/requires the scoped Vsemu Integrator/);
	assert.throws(()=>scopedIntegratorBrowser("integrator","trusted-workspace",{...binding,repoId:4}),/requires the scoped Vsemu Integrator/);
	assert.throws(()=>scopedIntegratorBrowser("integrator","trusted-workspace",{...binding,repository:"owner/other"}),/requires the scoped Vsemu Integrator/);
	assert.throws(()=>scopedIntegratorBrowser("integrator","trusted-workspace",{...binding,revision:"f".repeat(40)}),/differs from the approved candidate/);
	assert.throws(()=>scopedIntegratorBrowser("integrator","trusted-workspace",{...binding,artifact:{...artifact,digest:"f".repeat(64)}}),/differs from the approved candidate/);
	assert.throws(()=>scopedIntegratorBrowser("integrator","trusted-workspace",{...binding,lease:lease("http://1.1.1.1:28931/")}),/outside its private route/);
});

test("the native attributed tool evidence checks the exact navigation, ordered snapshot and secret proof marker",()=>{
	const granted=lease(), url=vsemuCandidateBrowserUrl(revision,artifact.digest);
	const blocks=[
		{type:"tool_use",name:"mcp__jam_vsemu_browser__browser_navigate",id:"navigate",input:{url}},
		{type:"tool_result",tool_use_id:"navigate",content:"Loaded"},
		{type:"tool_use",name:"mcp__jam_vsemu_browser__browser_snapshot",id:"snapshot",input:{}},
		{type:"tool_result",tool_use_id:"snapshot",content:[{text:"Document.\nIndependent browser proof marker: "+granted.marker}]},
	];
	assert.equal(nativeVsemuBrowserTools(blocks,granted),true);
	assert.equal(nativeVsemuBrowserTools([{...blocks[0]!,input:{url:"http://8.8.8.8/"}},...blocks.slice(1)],granted),false);
	assert.equal(nativeVsemuBrowserTools([blocks[0]!,{...blocks[1]!,is_error:true},...blocks.slice(2)],granted),false);
	assert.equal(nativeVsemuBrowserTools([blocks[2]!,...blocks.slice(0,2),blocks[3]!],granted),false);
	assert.equal(nativeVsemuBrowserTools(blocks,{...granted,marker:"f".repeat(64)}),false);
	const proof={revision,artifact:artifact.digest,navigated:true as const,snapshot:true as const};
	assert.equal(verifyVsemuBrowserVerdict("PASS\nBrowser proof: "+granted.marker,granted,proof).output,"PASS");
	assert.throws(()=>verifyVsemuBrowserVerdict("PASS",granted,proof),/original scoped Vsemu browser proof/);
});

test("official stdio MCP client sees two tools and cannot load another destination",async t=>{
	const root=await mkdtemp(join(tmpdir(),"jam-vsemu-mcp-"));
	t.after(()=>rm(root,{recursive:true,force:true}));
	const checkout=fileURLToPath(new URL("../..",import.meta.url));
	const host=join(root,"host");
	execFileSync(process.execPath,[join(checkout,"scripts/install-publisher-layout.mjs"),checkout,
		join(checkout,"dist/src"),host,join(root,"onboarding"),"0600"]);
	const {candidateBrowserBridge}=await import(pathToFileURL(join(host,"vsemu-browser-bridge.mjs")).href);
	let renderCount=0, allowed=true;
	const granted=lease();
	const bridge=candidateBrowserBridge({
		lease:granted,peer:"127.0.0.1",
		authorize:()=>{if(!allowed)throw Error("withdrawn");},
		render:async()=>{
			renderCount++;
			return {revision,artifact:artifact.digest,view:"Exact isolated candidate DOM",marker:granted.marker};
		},
		close:()=>bridge.close(),
	});
	bridge.listen(0,"127.0.0.1");
	await once(bridge,"listening");
	t.after(()=>{bridge.close();bridge.closeAllConnections();});
	granted.endpoint="http://127.0.0.1:"+(bridge.address() as AddressInfo).port+"/";
	const {NODE_TEST_CONTEXT:_test,...environment}=process.env;
	const transport=new StdioClientTransport({command:process.execPath,
		args:[join(checkout,"dist/src/vsemu-browser-mcp.js")],
		env:{...environment as Record<string,string>,JAM_VSEMU_BROWSER_LEASE:JSON.stringify(granted)}});
	const client=new Client({name:"offline-integrator-fixture",version:"1.0.0"});
	await client.connect(transport);
	t.after(()=>client.close());
	const {tools}=await client.listTools();
	assert.deepEqual(tools.map(tool=>tool.name),["browser_navigate","browser_snapshot"]);
	assert.equal((await client.callTool({name:"browser_snapshot",arguments:{}})).isError,true);
	assert.equal((await client.callTool({name:"browser_navigate",arguments:{url:"https://www.example.test/"}})).isError,true);
	assert.equal((await client.callTool({name:"browser_run_code",arguments:{}})).isError,true);
	await assert.rejects(callVsemuBrowser({...granted,token:"f".repeat(64)},"navigate",vsemuCandidateBrowserUrl(revision,artifact.digest)),/rejected/);
	assert.equal(renderCount,0);
	const url=vsemuCandidateBrowserUrl(revision,artifact.digest);
	assert.equal((await client.callTool({name:"browser_navigate",arguments:{url}})).isError,undefined);
	await assert.rejects(callVsemuBrowser(granted,"attest"),/rejected/);
	const snapshot=await client.callTool({name:"browser_snapshot",arguments:{}});
	assert.match(JSON.stringify(snapshot),/Exact isolated candidate DOM/);
	assert.match(JSON.stringify(snapshot),new RegExp(granted.marker));
	const proof=await callVsemuBrowser(granted,"attest");
	assert.deepEqual(proof,{revision,artifact:artifact.digest,navigated:true,snapshot:true});
	assert.equal(renderCount,1);
	allowed=false;
	await assert.rejects(callVsemuBrowser(granted,"attest"),/rejected/);
	assert.equal(await callVsemuBrowser(granted,"close").then(value=>value.closed),true);
});
