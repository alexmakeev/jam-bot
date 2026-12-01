import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { requireVsemuAssertionRed, requireVsemuGreen } from "../src/development-evidence.js";
import { vsemuPrivateBrowserUrl } from "../src/vsemu-browser-qualification.js";
import { vsemuRecipe, vsemuTestPaths } from "../src/vsemu-validation.js";

const checkout = fileURLToPath(new URL("../..", import.meta.url));
const sha = "a".repeat(40), base = "b".repeat(40), tree = "c".repeat(40);
const release = "assets/releases/2026-11-30_18-00-00-" + "b".repeat(20) + "/";
const hashes = {
	lock: "6e50803d8029ec96d32d6b7f808c3f12d1aed39295f34011a4bffb435c715a16",
	package: "e51e0d80f35811b6eb5c2a96cf999d5bbbaae3ed25ff09e87ebf1ae650d457ad",
};
async function fixture(t: import("node:test").TestContext) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "jam-vsemu-validation-")));
	t.after(() => rm(root, {recursive: true, force: true}));
	const host = join(root, "host");
	execFileSync(process.execPath,[join(checkout,"scripts/install-publisher-layout.mjs"),checkout,
		join(checkout,"dist/src"),host,join(root,"onboarding"),"0600"]);
	return {root,host};
}

test("Vsemu runner distinguishes the failed assertion in a plain script from missing imports", async t => {
	const {root,host}=await fixture(t);
	const unit=join(host,"vsemu-unit-tests.mjs");
	const gate=join(root,"gate");
	await mkdir(gate);
	await writeFile(join(gate,"vsemu-unit-tests.mjs"),
		await (await import("node:fs/promises")).readFile(unit));
	await symlink(join(host,"runtime","vsemu-validation.js"),join(gate,"vsemu-validation.js"));
	await mkdir(join(root,"scripts"));
	const path=vsemuTestPaths[0], artifact=join(root,path);
	const receipt="Vsemu validation: "+JSON.stringify({version:vsemuRecipe,
		execution:{stage:"test-red",tree,productionRevision:base,testRevision:sha},
		tests:[path],...hashes});
	const {NODE_TEST_CONTEXT: _parentTest, ...environment} = process.env;
	const run = () => spawnSync(process.execPath,["--test",
		"--test-reporter="+join(host,"unit-reporter.mjs"),join(gate,"vsemu-unit-tests.mjs")],
		{cwd:root,encoding:"utf8",env:{...environment,JAM_VSEMU_TESTS:JSON.stringify([path])}});
	await writeFile(artifact,"import assert from 'node:assert/strict'; assert.equal(1,2);");
	const assertion=run();
	assert.equal(assertion.status,1,assertion.stdout+"\n"+assertion.stderr);
	assert.equal(requireVsemuAssertionRed(receipt+"\n"+assertion.stdout,sha,{productionRevision:base,tree}).assertions,1);
	await writeFile(artifact,"import './missing.mjs';");
	const setup=run();
	assert.equal(setup.status,1);
	assert.throws(() => requireVsemuAssertionRed(receipt+"\n"+setup.stdout,sha,{productionRevision:base,tree}), /assertion failures/);
	await writeFile(artifact,"import assert from 'node:assert/strict'; assert.equal(1,1);");
	assert.equal(run().status,0);
});

test("the isolated source handoff is readable under a private umask and contains only exact Git blobs",async t=>{
	const {root,host}=await fixture(t);
	const {stageVsemuSourceMount}=await import(pathToFileURL(join(host,"vsemu-validation.mjs")).href);
	const checkout=join(root,"candidate");
	await mkdir(join(checkout,"src"),{recursive:true,mode:0o700});
	const run=(...args:string[])=>execFileSync("git",args,{cwd:checkout,encoding:"utf8"}).trimEnd();
	run("init","-q");
	await writeFile(join(checkout,"src","index.js"),"export const pinned = true;\n",{mode:0o600});
	await writeFile(join(checkout,"run.sh"),"#!/bin/sh\nexit 0\n",{mode:0o700});
	await chmod(join(checkout,"run.sh"),0o700);
	run("add","--","src/index.js","run.sh");
	const gitTree=run("write-tree");
	await writeFile(join(checkout,"untracked.txt"),"exclude");
	await symlink("/untrusted/path",join(checkout,"ignored-link"));
	const tracked=["run.sh","src/index.js"];
	const umask=process.umask(0o077);
	try {
		const mounted=await stageVsemuSourceMount(checkout,gitTree,tracked);
		assert.deepEqual((await readdir(mounted)).sort(),["run.sh","src"]);
		assert.equal((await stat(mounted)).mode & 0o777,0o755);
		assert.equal((await stat(join(mounted,"src","index.js"))).mode & 0o777,0o644);
		assert.equal((await stat(join(mounted,"run.sh"))).mode & 0o777,0o755);
		assert.equal(await readFile(join(mounted,"src","index.js"),"utf8"),"export const pinned = true;\n");
		assert.equal((await stat(checkout)).mode & 0o777,0o700);
		await assert.rejects(stageVsemuSourceMount(checkout,gitTree,[...tracked,"untracked.txt"]),/selected Git tree/);
		await writeFile(join(checkout,"src","index.js"),"bytes different from index\n");
		await assert.rejects(stageVsemuSourceMount(checkout,gitTree,tracked),/source bytes differ/);
		await writeFile(join(checkout,"src","index.js"),"export const pinned = true;\n");
		run("add","--","ignored-link");
		await assert.rejects(stageVsemuSourceMount(checkout,run("write-tree"),[...tracked,"ignored-link"]),/Unsupported file mode/);
	} finally { process.umask(umask); }
});

test("combined artifact evidence binds checks, exact bytes, revision, browser, and atomic activation", async t => {
	const {root,host}=await fixture(t);
	const validation=await import(pathToFileURL(join(host,"vsemu-validation.mjs")).href);
	const {activateVsemuDev,activateAndProveVsemuDev}=await import(pathToFileURL(join(host,"vsemu-dev-activation.mjs")).href);
	const {readVsemuDevRequest,retainedAssetsName}=await import(pathToFileURL(join(host,"vsemu-dev-server.mjs")).href);
	const frame=(path:string,text:string) => JSON.stringify([path,Buffer.from(text).toString("base64")]);
	const files=[frame("index.html","<html>exact</html>"),frame("sw.js","worker"),frame(release+"catalog.js","app"),
		frame(release+"catalog.css","style"),frame(release+"games/demo/index.html","<article>lesson</article>")];
	const {manifest,entries}=validation.parseVsemuArtifact(files.join("\n"),sha,tree);
	assert.throws(()=>validation.parseVsemuArtifact([...files,frame("assets/releases/"+release+"/../../bad.js","unsafe")].join("\n"),sha,tree));
	assert.throws(()=>validation.parseVsemuArtifact([...files,files[0]].join("\n"),sha,tree), /inventory/);
	const checked="Vsemu validation: "+JSON.stringify({version:vsemuRecipe,
		execution:{stage:"test",tree,productionRevision:sha,testRevision:sha},tests:vsemuTestPaths,...hashes});
	const units="Unit results: "+JSON.stringify({version:"unit-assertions-v2",passed:6,failed:0,assertions:0,aggregates:0,
		skipped:0,todo:0,suites:0,assertionOnly:false,failures:[]});
	const browser="Vsemu browser: "+JSON.stringify({revision:sha,artifact:manifest.digest,
		checks:["lesson-frame","wrong-answer","correct-answer","stage-one","reload-persistence"]});
	const artifact={tree,digest:manifest.digest};
	assert.equal(requireVsemuGreen([checked,units,browser].join("\n"),sha,tree,artifact).passed,6);
	const log=[checked,units,browser].join("\n");
	const catalog = {version:1,revision:sha,tree,artifact:manifest.digest,check:"home-family-draft-navigation"};
	const addCatalog = (proof: typeof catalog) => log + "\nVsemu catalog: " + JSON.stringify(proof);
	assert.equal(requireVsemuGreen(addCatalog(catalog),sha,tree,artifact,true).passed,6);
	assert.throws(()=>requireVsemuGreen(log,sha,tree,artifact,true),/trusted Vsemu catalog/);
	assert.throws(()=>requireVsemuGreen(addCatalog({...catalog,tree:base}),sha,tree,artifact,true),/exact artifact/);
	assert.throws(()=>requireVsemuGreen([checked,units,browser].join("\n"),sha,tree,{...artifact,digest:"7".repeat(64)}), /Chromium/);
	const artifactRoot=join(root,"artifacts"), candidate=join(artifactRoot,sha);
	for (const [path,bytes] of entries) {
		const file=join(candidate,"dist",path);
		await mkdir(dirname(file),{recursive:true});
		await writeFile(file,bytes);
	}
	await writeFile(join(candidate,"manifest.json"),JSON.stringify(manifest));
	assert.deepEqual(await validation.confirmedVsemuArtifact({vsemuArtifactRoot:artifactRoot},sha,artifact),artifact);
	const directory=join(root,"dev");
	const previousAsset = "assets/releases/2026-11-29_18-00-00-"+"d".repeat(20)+"/games/demo/index.html";
	const previous = join(directory,"releases","previous-release");
	await mkdir(dirname(join(previous,previousAsset)),{recursive:true});
	await writeFile(join(previous,previousAsset),"<article>retained</article>");
	await writeFile(join(previous,"index.html"),"<html>old</html>");
	await symlink("releases/previous-release",join(directory,"current"));
	const publication={sha,artifact};
	await assert.rejects(activateVsemuDev({directory,artifactRoot,publication,readPublished:async()=>({sha:base,artifact})}), /current verified publication/);
	assert.equal(await readlink(join(directory,"current")),"releases/previous-release");
	let reads=0;
	await assert.rejects(activateVsemuDev({directory,artifactRoot,publication,readPublished:async()=> ++reads===1 ? publication : {sha:base,artifact}}), /current verified publication/);
	assert.equal(await readlink(join(directory,"current")),"releases/previous-release");
	await assert.rejects(readVsemuDevRequest(directory,"/"+release+"catalog.js"),{code:"ENOENT"});
	await activateVsemuDev({directory,artifactRoot,publication,readPublished:async()=>publication});
	assert.equal(await readlink(join(directory,"previous")),"releases/previous-release");
	assert.match(await readlink(join(directory,"current")),new RegExp(sha));
	assert.equal((await readVsemuDevRequest(directory,"/")).data.toString(),"<html>exact</html>");
	assert.equal((await readVsemuDevRequest(directory,"/"+previousAsset.replace("index.html",""))).data.toString(),"<article>retained</article>");
	assert.equal((await readVsemuDevRequest(directory,"/"+release+"catalog.js")).cacheControl,"public, max-age=31536000, immutable");
	await assert.rejects(readVsemuDevRequest(directory,"/retained-assets/forbidden.json"), /Unknown public Dev path/);
	await assert.rejects(readVsemuDevRequest(directory,"/"+release+"..%2F..%2Fmanifest.json"), /Unknown public Dev path/);
	await writeFile(join(previous,previousAsset),"<article>changed</article>");
	await assert.rejects(readVsemuDevRequest(directory,"/"+previousAsset),/bytes changed/);
	assert.equal((await activateVsemuDev({directory,artifactRoot,publication,readPublished:async()=>publication})).alreadyActive,true);
	const nextDev=join(root,"next-dev");
	await mkdir(join(nextDev,"releases","previous-release"),{recursive:true});
	await writeFile(join(nextDev,"releases","previous-release","index.html"),"<html>old fixture</html>");
	await symlink("releases/previous-release",join(nextDev,"current"));
	const batch="c9c6fa3a-b078-4ede-9052-81c810d6f674";
	let proofs=0;
	const activation={
		directory:nextDev,artifactRoot,publication,batch,generation:2,capability:"1".repeat(64),
		readPublished:async()=>({...publication,batch}),
		prove:async()=>{
			if (++proofs===1) throw Error("fixture interrupted after activation");
			return {catalog,served:"f".repeat(64),container:"3".repeat(64)+"|true|2026-11-30T20:00:00Z|127.0.0.1:4183"};
		},
	};
	await assert.rejects(activateAndProveVsemuDev(activation),/interrupted after activation/);
	const activated=await stat(join(nextDev,"current"));
	const record=join(nextDev,retainedAssetsName,release.split("/")[2]+".json");
	await unlink(record);
	await assert.rejects(activateAndProveVsemuDev({...activation,verifyOnly:true}),/Missing original Dev verification outcome/);
	await assert.rejects(readFile(record),{code:"ENOENT"});
	const exact=await activateAndProveVsemuDev(activation);
	await readFile(record);
	assert.equal((await stat(join(nextDev,"current"))).ino,activated.ino);
	assert.equal(await readlink(join(nextDev,"previous")),"releases/previous-release");
	assert.equal(exact.proof.batch,batch);
	assert.deepEqual(await activateAndProveVsemuDev(activation),exact);
	assert.deepEqual(await activateAndProveVsemuDev({...activation,verifyOnly:true}),exact);
	assert.equal(proofs,2);
	await assert.rejects(activateAndProveVsemuDev({...activation,generation:3}),/original pointer and authorization/);
	await unlink(join(nextDev,"current"));
	await symlink("releases/previous-release",join(nextDev,"current"));
	await assert.rejects(activateAndProveVsemuDev(activation),/original pointer and authorization/);
	assert.equal(await readlink(join(nextDev,"current")),"releases/previous-release");
	assert.equal(proofs,2);
	await writeFile(join(candidate,"dist","index.html"),"<html>other bytes</html>");
	await assert.rejects(validation.confirmedVsemuArtifact({vsemuArtifactRoot:artifactRoot},sha,artifact), /differs from its manifest/);
});

test("Dev proof compares the actual response and rejects stale bytes, redirects and a disconnected server", async t=>{
	const {host}=await fixture(t);
	const {verifyVsemuServedFile,vsemuArtifactFile}=await import(pathToFileURL(join(host,"vsemu-validation.mjs")).href);
	const exact=Buffer.from('<main>current</main>');
	const file=vsemuArtifactFile("index.html",exact);
	let status=200, bytes=exact;
	const server=createServer((_request,response)=>{
		response.writeHead(status,{"Content-Type":file.contentType,"Cache-Control":file.cacheControl,Location:"/other"});
		response.end(bytes);
	});
	await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
	t.after(()=>server.close());
	const address=server.address();
	assert.ok(address && typeof address==="object");
	const origin="http://127.0.0.1:"+address.port;
	assert.deepEqual(await verifyVsemuServedFile(origin,"/",file),exact);
	bytes=Buffer.from('<main>changed</main>');
	await assert.rejects(verifyVsemuServedFile(origin,"/",file),/bytes differ/);
	status=302;
	await assert.rejects(verifyVsemuServedFile(origin,"/",file),/response differs/);
	await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
	await assert.rejects(verifyVsemuServedFile(origin,"/",file), /fetch failed/);
});

test("native browser neutral qualification rejects public or credential-bearing routes", () => {
	assert.equal(vsemuPrivateBrowserUrl("http://172.18.0.3:28931/mcp",true),"http://172.18.0.3:28931/mcp");
	for (const url of ["https://example.com:28931/mcp","http://8.8.8.8:28931/mcp","http://127.0.0.1:28931/admin",
		"http://user:token@127.0.0.1:28931/mcp","http://127.0.0.1:28931/mcp?key=secret"])
		assert.throws(()=>vsemuPrivateBrowserUrl(url,true),/private Vsemu browser route/);
});

test("the root publisher under umask 077 gives the nonroot Dev reader only verified public artifacts", {
	skip:process.platform!=="linux" || process.getuid?.()!==0,
}, async t=>{
	const {root,host}=await fixture(t);
	await chmod(root,0o711);
	const {activateVsemuDev}=await import(pathToFileURL(join(host,"vsemu-dev-activation.mjs")).href);
	const {parseVsemuArtifact}=await import(pathToFileURL(join(host,"vsemu-validation.mjs")).href);
	const artifactRoot=join(root,"artifacts");
	const directory=join(root,"dev");
	const publicReader=join(root,"dev-server.mjs");
	await writeFile(publicReader,await readFile(join(host,"vsemu-dev-server.mjs")));
	await chmod(publicReader,0o644);
	const umask=process.umask(0o077);
	try {
		await mkdir(directory,{mode:0o700});
		await chmod(directory,0o755);
		const prepare=async (revision:string, slug:string) => {
			const draft="assets/releases/2026-12-01_02-42-47-"+slug.repeat(20)+"/catalog.js";
			const rows=Object.entries({"index.html":"<html>"+slug+"</html>","sw.js":"worker "+slug,[draft]:"catalog "+slug,[draft.replace("catalog.js","catalog.css")]:"style "+slug});
			const {manifest,entries}=parseVsemuArtifact(rows.map(([path,data])=>JSON.stringify([path,Buffer.from(data).toString("base64")])).join("\n"),revision,tree);
			const source=join(artifactRoot,revision);
			for(const [path,bytes] of entries) {
				const f=join(source,"dist",path);
				await mkdir(dirname(f),{recursive:true});
				await writeFile(f,bytes);
				await chmod(f,0o644);
				for(let parent=dirname(f);parent!==source;parent=dirname(parent)) await chmod(parent,0o755);
			}
			await writeFile(join(source,"manifest.json"),JSON.stringify(manifest));
			return {publication:{sha:revision,artifact:{digest:manifest.digest,tree}},draft,source};
		};
		const a=await prepare(sha,"a");
		const b=await prepare(base,"b");
		const activate=({publication}:typeof a)=>activateVsemuDev({directory,artifactRoot,publication,readPublished:async()=>publication});
		await activate(a);
		const prior=await readlink(join(directory,"current"));
		await activate(b);
		assert.equal(await readlink(join(directory,"previous")),prior);
		assert.equal((await stat(a.source)).mode&0o777,0o700);
		assert.equal((await stat(b.source)).mode&0o777,0o700);
		assert.equal(process.umask(),0o077);
		const input=`import {readVsemuDevRequest} from ${JSON.stringify(pathToFileURL(publicReader).href)};
const rows=[];
for(const route of ${JSON.stringify(["/","/sw.js","/"+b.draft,"/"+a.draft])}) {
  const reply=await readVsemuDevRequest(${JSON.stringify(directory)},route);
  rows.push([reply.data.toString(),reply.cacheControl]);
}
try { await readVsemuDevRequest(${JSON.stringify(directory)},"/manifest.json"); process.exitCode=2; } catch {}
console.log(JSON.stringify({uid:process.getuid(),rows}));`;
		const result=spawnSync(process.execPath,["--input-type=module","-e",input],{uid:1000,gid:1000,encoding:"utf8"});
		assert.equal(result.status,0,result.stderr);
		assert.deepEqual(JSON.parse(result.stdout),{uid:1000,rows:[
			["<html>b</html>","no-cache"],["worker b","no-cache"],
			["catalog b","public, max-age=31536000, immutable"],["catalog a","public, max-age=31536000, immutable"],
		]});
	} finally {process.umask(umask);}
});
