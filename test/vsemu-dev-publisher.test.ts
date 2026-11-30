import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, chown, mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { type ContinuousTaskScope } from "../src/continuous-task.js";
import { recordContinuousTaskRequest, verifyContinuousTaskLedger } from "../src/continuous-task-ledger.js";
import { IntegrationQueue } from "../src/integration-queue.js";
import { approvalFromEvent } from "../src/task-approval.js";
import { openTopic } from "../src/topics.js";

test("installed Vsemu broker requires durable publication and live current main with real Dev flock", {
	skip: process.platform!=="linux",
}, async t => {
	const root = await realpath(await mkdtemp(join(tmpdir(),"jam-dev-publisher-")));
	t.after(()=>rm(root,{recursive:true,force:true}));
	const source = fileURLToPath(new URL("../..",import.meta.url));
	const host = join(root,"publisher"), onboard = join(root,"ci-onboarding");
	execFileSync(process.execPath,[join(source,"scripts/install-publisher-layout.mjs"),source,
		join(source,"dist/src"),host,onboard,"0600"]);
	const state = join(root,"state"), exchange = join(root,"exchange"), artifactRoot=join(root,"artifacts"), dev=join(root,"dev");
	const before="a".repeat(40), revision="b".repeat(40), tree="c".repeat(40);
	const scope: ContinuousTaskScope = {server:randomUUID(),app:10,account:30,installation:20,repoId:1448506403,
		repository:"alexmakeev/vsemu-ru",generation:2,targetBranch:"main",defaultClass:"development"};
	await mkdir(exchange,{mode:0o700});
	await mkdir(join(dev,"releases","baseline"),{recursive:true});
	await symlink("releases/baseline",join(dev,"current"));
	const lock = join(dev,"update.lock");
	await writeFile(lock,"",{mode:0o600});

	const route = await openTopic(state,{...scope,cwd:join(state,"leo")});
	t.after(()=>route.journal.db.close());
	route.journal.registerContinuousTasks(scope,[]);
	const delivery=randomUUID(), user={id:30,login:"maintainer",type:"User"};
	const issue={number:4,id:104,title:"Improve Dev site",body:"Files: README.md",type:{id:7,name:"Task"},user,
		locked:true,state:"closed",state_reason:"completed",labels:[]};
	const approved = {delivery,issue:4,issueId:104,title:issue.title,body:issue.body,action:"task" as const,
		typeId:7,actorId:user.id,actorLogin:user.login,authorId:user.id,authorLogin:user.login,approvalSource:"typed" as const,
		continuous:{delivery,payloadDigest:"d".repeat(64),effectiveClass:"development" as const,classSource:"files" as const}};
	route.journal.beginAdmission(approved);
	route.journal.finishAdmission(delivery);
	route.journal.next();
	route.journal.complete({issue:4,delivery,disposition:"intake_received"});
	route.journal.nextWorker();
	route.journal.checkpointSpecification(4,"ready");
	route.journal.finishWorker(delivery);
	const queue = new IntegrationQueue(route.journal.db);
	queue.ready({issue:4,branch:"jam/issue-4",sha:revision});
	const batch=queue.claim({targetSize:1})!;
	const {parseVsemuArtifact}=await import(pathToFileURL(join(host,"vsemu-validation.mjs")).href);
	const release = "assets/releases/2026-11-30_18-00-00-"+"a".repeat(20)+"/";
	const files = [["index.html","<html>reviewed</html>"],["sw.js","worker"],[release+"catalog.js","app"],
		[release+"catalog.css","style"]].map(([path,body])=>JSON.stringify([path,Buffer.from(body!).toString("base64")]));
	const {manifest,entries}=parseVsemuArtifact(files.join("\n"),revision,tree);
	for (const [path,bytes] of entries) {
		const file=join(artifactRoot,revision,"dist",path);
		await mkdir(dirname(file),{recursive:true,mode:0o700});
		await writeFile(file,bytes);
	}
	await writeFile(join(artifactRoot,revision,"manifest.json"),JSON.stringify(manifest));
	const artifact={tree,digest:manifest.digest};
	const publication = {action:"publish",repo:scope.repository,sha:revision,base:before,expected:before,
		artifact,cards:[{issue:4,approval:approvalFromEvent(approved)}]};
	recordContinuousTaskRequest(join(state,"intake.sqlite"),publication);
	const activation={...publication,action:"activate-vsemu-dev"};
	const receiverUid=process.getuid?.()===0 ? 1000 : undefined;
	const hostTmp=join(root,"publisher-tmp");
	await mkdir(hostTmp,{mode:0o700});
	if (receiverUid) {
		await chmod(state,0o700);
		await chown(exchange,receiverUid,receiverUid);
		for (const path of [dev,join(dev,"releases","baseline")]) await chown(path,receiverUid,receiverUid);
		for (const path of [state,...["intake.sqlite","intake.sqlite-wal","intake.sqlite-shm"].map(name=>join(state,name))])
			await chown(path,receiverUid,receiverUid);
		assert.throws(()=>verifyContinuousTaskLedger(join(state,"intake.sqlite"),scope,[],"authorize"),/Unsafe continuous/);
		await chown(join(state,"intake.sqlite-wal"),0,0);
		assert.throws(()=>verifyContinuousTaskLedger(join(state,"intake.sqlite"),scope,[],"authorize",undefined,receiverUid),
			/Unsafe continuous/);
		await chown(join(state,"intake.sqlite-wal"),receiverUid,receiverUid);
	}
	const controls=join(root,"controls.json");
	await writeFile(controls,JSON.stringify({head:revision}));
	await writeFile(join(onboard,"publisher-transport.mjs"),`
		import assert from "node:assert/strict";
		import { readFile } from "node:fs/promises";
		export async function openCiPublisher() {
			const repo=${JSON.stringify(scope.repository)};
			const sha=${JSON.stringify(revision)};
			const pr={number:11,merged:true,head:{sha},base:{ref:"main",repo:{full_name:repo}}};
			const stem="repos/"+repo;
			return {targetBranch:"main",git:()=>assert.fail("Dev activation must never execute Git"),
				api:async (path, method="GET")=>{
					assert.equal(method,"GET");
					if (path===stem+"/issues/4")return ${JSON.stringify(issue)};
					if (path===stem+"/collaborators/maintainer/permission")return {user:{id:30,type:"User"},permission:"write"};
					if (path===stem+"/git/ref/heads/main")return {object:{sha:JSON.parse(await readFile(${JSON.stringify(controls)},"utf8")).head}};
					if (path.startsWith(stem+"/pulls?state=closed&base=main&head="))return [pr];
					if (path===stem+"/pulls/11")return pr;
					assert.fail("Unexpected API operation "+path);
				}};
		}
	`);
	const config = join(host,"publisher.json");
	await writeFile(config,JSON.stringify({
		projects:{[scope.repository]:{recipe:"vsemu-vue-site-v1",image:"sha256:"+"e".repeat(64),vsemuArtifactRoot:artifactRoot,vsemuDevRoot:dev,vsemuDevOwnerUid:receiverUid,
			releaseProfile:{repoId:scope.repoId,profileRef:"main"}}},
		scopedPublisher:{targetBranch:"main",scope:{repo:scope.repository,repoId:scope.repoId,actorId:scope.account},
			appCredential:{reference:{provider:"github-app",app:scope.app,installation:scope.installation,
				account:scope.account,repo:scope.repoId,generation:scope.generation}},
			continuous:{server:scope.server,defaultClass:scope.defaultClass,journalPath:join(state,"intake.sqlite"),trustedReceiverUid:receiverUid,trustedReceiverGid:receiverUid}},
	}),{mode:0o600});
	async function request({locked=true,claimed=false,request=activation}={}) {
		const brokerRequestId=randomUUID();
		const dir=join(exchange,brokerRequestId);
		await mkdir(dir,{mode:0o700});
		const packet=join(dir,claimed?"request.json":"request.ready");
		await writeFile(packet,JSON.stringify({...request,brokerRequestId}),{mode:0o600});
		if (receiverUid) {
			await chown(dir,receiverUid,receiverUid);
			await chown(packet,receiverUid,receiverUid);
		}
		const args=[process.execPath,join(host,"profile-broker.mjs"),exchange,config];
		const options={encoding:"utf8" as const,timeout:10000,env:{...process.env,TMPDIR:hostTmp}};
		const result=locked ? spawnSync("flock",["-n","-F",lock,...args],options) :
			spawnSync(args[0]!,args.slice(1),options);
		assert.equal(result.status,0,result.stderr);
		const answer=join(dir,"answer.json");
		if (receiverUid) {
			const info=await stat(answer);
			assert.equal(info.uid,0);
			assert.equal(info.gid,receiverUid);
			assert.equal(info.mode & 0o777,0o640);
		}
		return JSON.parse(await readFile(answer,"utf8"));
	}
	assert.match((await request({locked:false})).error,/exclusive update lock/);
	assert.equal((await request()).ok,false);
	assert.equal(await readlink(join(dev,"current")),"releases/baseline");
	const receipt=join(state,"integration",batch.id,"published.json");
	await mkdir(dirname(receipt),{mode:0o700,recursive:true});
	await writeFile(receipt,JSON.stringify({sha:revision,artifact}));
	if (receiverUid) {
		for (const path of [receipt,dirname(receipt),dirname(dirname(receipt))]) await chown(path,receiverUid,receiverUid);
	}
	await writeFile(controls,JSON.stringify({head:before}));
	assert.match((await request()).error,/current confirmed main revision/);
	assert.equal(await readlink(join(dev,"current")),"releases/baseline");
	assert.match((await request({request:{...activation,artifact:{...artifact,digest:"f".repeat(64)}}})).error,/artifact|authorization/);
	await writeFile(controls,JSON.stringify({head:revision}));
	const first=await request();
	assert.equal(first.ok,true,JSON.stringify(first));
	assert.equal(first.value.devActivation.sha,revision);
	assert.equal(first.value.devActivation.digest,artifact.digest);
	assert.equal(await readlink(join(dev,"previous")),"releases/baseline");
	assert.equal((await request({claimed:true})).value.devActivation.alreadyActive,true);
});
