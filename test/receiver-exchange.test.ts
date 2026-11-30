import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, chown, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("root delivers only readable scoped results to the pinned nonroot receiver", {
	skip: process.platform!=="linux" || process.getuid?.()!==0,
}, async t=>{
	const {withReceiverExchangeOutputs,vsemuSeedLimit}=await import(new URL("../../scripts/macos/receiver-exchange.mjs",import.meta.url).href);
	const parent=await realpath(await mkdtemp(join(tmpdir(),"jam-output-")));
	const previous=process.env.TMPDIR;
	t.after(async ()=>{
		if (previous===undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR=previous;
		await rm(parent,{recursive:true,force:true});
	});
	const uid=1000,gid=1000;
	await chmod(parent,0o711);
	const root=join(parent,"exchange"),hostTemp=join(parent,"private");
	await mkdir(root,{mode:0o700});
	await mkdir(hostTemp,{mode:0o700});
	process.env.TMPDIR=hostTemp;
	await chown(root,uid,gid);
	const dir=join(root,randomUUID());
	await mkdir(dir,{mode:0o700});
	await chown(dir,uid,gid);
	const packet=join(dir,"request.json");
	await writeFile(packet,'{"action":"seed"}',{mode:0o600});
	await chown(packet,uid,gid);
	const source=join(hostTemp,"seed.bundle");
	await writeFile(source,"known seed bytes",{mode:0o600});
	const scope={root,dir,uid,gid};
	await withReceiverExchangeOutputs(scope,async(io: any)=>{
		assert.deepEqual(await io.request(),{action:"seed"});
		await io.seed(source);
		await io.publish("progress.json","progress");
		await io.publish("workspace-reads.jsonl","audit");
		await io.reply("answer");
		assert.equal((await io.readClaim()).toString(),"answer");
		await assert.rejects(io.publish("peer-secret","must stay private"),/outside the scoped/);
	});
	const outputNames=["answer.json","seed.bundle","progress.json","workspace-reads.jsonl"];
	for (const name of outputNames) {
		const f=await lstat(join(dir,name));
		assert.equal(f.uid,0);
		assert.equal(f.gid,gid);
		assert.equal(f.mode & 0o777,0o640);
	}
	const access=(actor:number,args:string[],group=actor)=>spawnSync(process.execPath,["--eval",`
		const fs=require("node:fs");
		for (const name of process.argv.slice(1)) fs.readFileSync(name);
	`,...args],{uid:actor,gid:group,encoding:"utf8"});
	assert.equal(access(uid,outputNames.map(name=>join(dir,name))).status,0);
	assert.match(access(1001,[join(dir,"answer.json")]).stderr,/EACCES/);
	assert.match(access(uid,[join(dir,"answer.json")],1001).stderr,/EACCES/);
	assert.match(access(uid,[join(dir,"answer.tmp")]).stderr,/EACCES/);
	await rm(join(dir,"answer.json"));
	await withReceiverExchangeOutputs(scope,async(io: any)=>{
		await io.publish("answer.json",await io.readClaim());
	});
	assert.equal(await readFile(join(dir,"answer.json"),"utf8"),"answer");

	const candidate=join(dir,"candidate.bundle"), large=32*1024*1024+1;
	await writeFile(candidate,"scoped candidate",{mode:0o600});
	await chown(candidate,uid,gid);
	await truncate(candidate,large);
	await withReceiverExchangeOutputs(scope,async(io:any)=>{
		await assert.rejects(io.candidate(),/Candidate bundle exceeds configured byte limit/);
	});
	let staged:string|undefined;
	await withReceiverExchangeOutputs({...scope,seedLimit:vsemuSeedLimit},async(io:any)=>{
		staged=await io.candidate();
		const copy=await lstat(staged!);
		assert.equal(copy.uid,0);
		assert.equal(copy.nlink,1);
		assert.equal(copy.mode & 0o777,0o600);
		assert.equal(copy.size,large);
		assert.notEqual(access(uid,[staged!]).status,0);
		await writeFile(candidate,"replacement");
		assert.equal((await lstat(staged!)).size,large);
		assert.equal((await readFile(staged!)).subarray(0,16).toString(),"scoped candidate");
	});
	await assert.rejects(lstat(staged!),{code:"ENOENT"});
	await truncate(candidate,vsemuSeedLimit+1);
	await withReceiverExchangeOutputs({...scope,seedLimit:vsemuSeedLimit},async(io:any)=>{
		await assert.rejects(io.candidate(),/Candidate bundle exceeds configured byte limit/);
		await rm(candidate);
		await symlink(source,candidate);
		await assert.rejects(io.candidate(),{code:"ELOOP"});
		await rm(candidate);
		await writeFile(candidate,"wrong owner",{mode:0o600});
		await assert.rejects(io.candidate(),/Unsafe receiver candidate bundle/);
	});
	await link(source,join(hostTemp,"linked-seed"));
	await withReceiverExchangeOutputs(scope,async(io: any)=>{
		await assert.rejects(io.seed(source),/Unsafe host output source/);
		await rm(packet);
		await symlink(source,packet);
		await assert.rejects(io.request(),{code:"ELOOP"});
	});
	const moved=join(root,randomUUID());
	await withReceiverExchangeOutputs(scope,async(io: any)=>{
		await rename(dir,moved);
		await symlink(moved,dir);
		await assert.rejects(io.publish("answer.json","stale receptor"),/exchanged its attached request/);
	});
	assert.equal(await readFile(join(moved,"answer.json"),"utf8"),"answer");
});
