import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp,rm,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { openCiPublisher } from "../scripts/ci-onboarding/publisher-transport.mjs";
import { openAppPublisherCredential, withAppGitCredential } from "../scripts/ci-onboarding/app-publisher-credential.mjs";

const run = promisify(execFile);
const repo = "owner/sandbox";
const fixtureToken = "ghs_fixture_no_real_credentials_0001";
const reference = { provider:"github-app", app:10, installation:20, account:30, repo:40, generation:2 };
const rev = "a".repeat(40);
async function fixture(t) {
	const root=await mkdtemp(join(tmpdir(),"jam-app-publisher-fixture-"));
	t.after(()=>rm(root,{recursive:true,force:true}));
	const peerTokenFile=join(root,"identity");
	await writeFile(peerTokenFile,"a".repeat(64),{mode:0o600});
	let now=Date.now(), mints=0;
	const requestIssuer=async (_socket,_peer,body)=>{
		const {provider,...ids}=reference;
		assert.deepEqual(body,{operation:body.operation,...ids,...(body.operation==="publisher_token"?{access:body.access}:{})});
		if(body.operation==="publisher_status")return {enabled:true,installation:20,repo:40};
		assert.equal(body.operation,"publisher_token");
		mints++;
		return {token:fixtureToken+String(mints),expires_at:new Date(now+3600000).toISOString()};
	};
	return {root,appCredential:{socketPath:"/run/jam-peers/publisher.sock",peerTokenFile,reference},requestIssuer,
		now:()=>now, advance:ms=>{now+=ms},mints:()=>mints};
}
test("publisher credentials renew with expiry and concurrent callers share one mint",async t=>{
	const f=await fixture(t);
	const source=await openAppPublisherCredential(f.appCredential,f);
	assert.equal(f.mints(),0);
	assert.deepEqual(await Promise.all([source.token(),source.token()]),[fixtureToken+"1",fixtureToken+"1"]);
	assert.equal(f.mints(),1);
	f.advance(3550000);
	assert.equal(await source.token(),fixtureToken+"2");
	source.invalidate(fixtureToken+"2");
	assert.equal(await source.token(),fixtureToken+"3");
	assert.equal(await source.token("write"),fixtureToken+"4");
	assert.equal(await source.token("write"),fixtureToken+"5");
	assert.equal(await source.token("read"),fixtureToken+"3");
});
test("native Git helper reads only the exact HTTPS repository and removes the private socket",async t=>{
	const f=await fixture(t);
	const gitDir=join(f.root,"repo");
	await run("/usr/bin/git",["init","--bare","-q",gitDir]);
	await withAppGitCredential(repo,fixtureToken,async ({helper,env})=>{
		const credentialEnv={...env,PATH:"/usr/bin:/bin",HOME:f.root,GIT_CONFIG_GLOBAL:"/dev/null",
			GIT_CONFIG_NOSYSTEM:"1",GIT_TERMINAL_PROMPT:"0"};
		const git=(data)=>new Promise((resolve,reject)=>{
			const child=execFile("/usr/bin/git",["-c","credential.helper=","-c","credential.useHttpPath=true",
				"-c","credential.helper="+helper,"credential","fill"],{cwd:gitDir,env:credentialEnv},
				(error,stdout)=>error?reject(error):resolve(stdout));
			child.stdin.end(data+"\n\n");
		});
		assert.match(await git("protocol=https\nhost=github.com\npath=owner/sandbox.git"),
			new RegExp("password="+fixtureToken+"\\b"));
		await assert.rejects(git("protocol=https\nhost=github.com\npath=owner/other.git"));
		await assert.rejects(git("protocol=https\nhost=example.com\npath=owner/sandbox.git"));
		assert(!Object.values(env).includes(fixtureToken));
	});
});
test("App transport keeps auth scoped and never repeats a failed write",async t=>{
	const f=await fixture(t);
	const calls=[];
	const repoRoute="/repos/"+repo;
	const transport=await openCiPublisher({
		scope:{repo,repoId:40,actorId:30},home:f.root,appCredential:f.appCredential,
	},{
		...f,request:async (url,opts)=>{
			const path=new URL(url).pathname;
			calls.push({path,method:opts.method});
			if(path===repoRoute)return Response.json({id:40,owner:{id:30},full_name:repo,private:true});
			if(path.endsWith("/git/ref/heads/dev"))return Response.json({ref:"refs/heads/dev",object:{sha:rev}});
			return new Response(null,{status:401});
		},
		execute:async(_,args,options)=>{
			if(args.includes("merge-base")) throw Error("fixture diverged ref");
			assert(!Object.values(options.env).some(value=>typeof value==="string"&&value.startsWith("ghs_")));
			assert(!args.some(value=>value.includes("ghs_")));
			return {stdout:args.includes("get-url")?"https://github.com/"+repo+".git":"ok"};
		},
	});
	await assert.rejects(transport.api("user"),/outside/);
	await assert.rejects(transport.api("repos/owner/other"),/outside/);
	await assert.rejects(transport.git(f.root,["push","origin",rev+":refs/heads/main"]),/outside/);
	await assert.rejects(transport.git(f.root,["push","--force-with-lease=refs/heads/dev:"+rev,"origin","b".repeat(40)+":refs/heads/dev"]),/not a fast-forward/);
	await transport.git(f.root,["ls-remote","origin","refs/heads/dev"]);
	await assert.rejects(transport.api("repos/"+repo+"/pulls","POST",{base:"dev",head:"jam/integration-"+rev}),/401/);
	assert.equal(calls.filter(call=>call.method==="POST").length,1);
	assert.equal(f.mints(),2);
	await transport.api("repos/"+repo);
	assert.equal(f.mints(),2);
});

test("scoped Git reports only the operation and a fixed failure classification", async t => {
	const f = await fixture(t);
	const ref = "refs/heads/jam/integration-" + rev;
	const secret = "ghs_opaque_fixture_credential_0001";
	let fault;
	let remoteCalls = 0;
	const transport = await openCiPublisher({
		scope: { repo, repoId: 40, actorId: 30 }, home: f.root, appCredential: f.appCredential,
	}, {
		...f,
		request: async url => new URL(url).pathname.endsWith("/git/ref/heads/dev")
			? Response.json({ ref: "refs/heads/dev", object: { sha: rev } })
			: Response.json({ id: 40, owner: { id: 30 }, full_name: repo, private: true }),
		execute: async (_, args) => {
			if (args.includes("get-url")) return { stdout: "https://github.com/" + repo + ".git" };
			if (args.includes("merge-base")) return { stdout: "" };
			remoteCalls++;
			throw Object.assign(new Error(secret), fault, { stderr: fault.stderr + "\n" + secret });
		},
	});

	const cases = [
		[["ls-remote", "origin", ref], { code: 128, stderr: "The requested URL returned error: 403" },
			"Scoped Git read remote ref failed (HTTP 403, exit 128)."],
		[["fetch", "--no-tags", "origin", "refs/heads/dev:refs/heads/base"], { code: 128, stderr: "unknown provider text" },
			"Scoped Git fetch base failed (unclassified, exit 128)."],
		[["push", "--force-with-lease=" + ref + ":", "origin", rev + ":" + ref], { code: 1, stderr: "[remote rejected] opaque details" },
			"Scoped Git create integration ref failed (remote rejected, exit 1). Reconcile remote effects before retrying a write."],
		[["push", "--force-with-lease=refs/heads/dev:" + rev, "origin", rev + ":refs/heads/dev"],
			{ code: 1, stderr: "[rejected] tested -> dev (stale info)" },
			"Scoped Git update dev failed (stale lease, exit 1). Reconcile remote effects before retrying a write."],
		[["push", "--force-with-lease=" + ref + ":", "origin", rev + ":" + ref], { killed: true, stderr: "" },
			"Scoped Git create integration ref failed (command interrupted). Reconcile remote effects before retrying a write."],
	];
	for (const [args, error, message] of cases) {
		fault = error;
		const before = remoteCalls;
		await assert.rejects(transport.git(f.root, args), { message });
		assert.equal(remoteCalls - before, 1);
	}
});
