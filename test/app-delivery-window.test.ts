import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	completeDeliveryCoverage, DeliveryReplayJournal, nextDeliveryCursor, reconcileDeliveryWindow,
	replayDeliveryWindow, scanDeliveryWindow,
} from "../src/app-delivery-window.js";

const base="https://api.github.com/app/hook/deliveries";
const current=Date.parse("2026-11-30T18:15:00Z");
const now=()=>current;
const app=10;
const guid=(n:number)=>"aaaaaaaa-aaaa-4aaa-aaaa-"+String(n).padStart(12,"0");
const anchor={guid:guid(0),attemptId:"100",deliveredAt:"2026-11-30T17:58:59Z"};
const window={app,startInclusive:"2026-11-30T18:00:00Z",endExclusive:"2026-11-30T18:10:00Z",
	overlapSeconds:60,witness:anchor,maxPages:10};
const large="900719925474099531";
const provider=(number:number,time:string,id=String(100+number),status:number|null=503,
	repository:number|null=40, redelivery=false)=>{
	const meta={id:"__ID__",guid:guid(number),delivered_at:time,redelivery,status_code:status,
		installation_id:repository===null?null:20,repository_id:repository,event:"issues",action:"typed",
		payload:{secret:"fictional metadata-only test should not expose me"}};
	return JSON.stringify(meta).replace('"__ID__"',id);
};
const report=(rows:string[],cursor?:string)=>new Response("["+rows.join(",")+"]",{
	headers:cursor?{link:'<'+base+'?per_page=100&cursor='+encodeURIComponent(cursor)+'>; rel="next"'}:{},
});
const witness=provider(0,anchor.deliveredAt,anchor.attemptId);
const pending=provider(1,"2026-11-30T18:00:00Z",large,0);
const working=provider(2,"2026-11-30T18:03:00Z","102",202,41);
const ignored=provider(3,"2026-11-30T18:04:00Z");
const held=provider(4,"2026-11-30T18:06:00Z");
const retry=provider(5,"2026-11-30T18:07:00Z");
const ambiguous=provider(6,"2026-11-30T18:08:00Z","106",200);
const boundary=provider(7,"2026-11-30T18:10:00Z","107");
function fake() {
	let pages=0,includeLater=false,lose=false;
	const posted:string[]=[];
	const calls:string[]=[];
	const request=async(url:URL,method:"GET"|"POST")=>{
		calls.push(method+" "+url.href);
		if (method==="POST") {
			posted.push(url.pathname);
			if (lose) throw Error("lost simulated acknowledgment");
			return new Response(null,{status:202});
		}
		pages++;
		const cursor=url.searchParams.get("cursor");
		if (!cursor) return report([
			...(includeLater?[provider(1,"2026-11-30T18:14:30Z","900719925474099532",202,40,true)]:[]),
			boundary,ambiguous,retry,held,
		],"opaque+/=1");
		assert.equal(cursor,"opaque+/=1");
		return report([ignored,working,pending,witness]);
	};
	return {request,calls,posted,get pages(){return pages;},seeLater(){includeLater=true;},loseReply(){lose=true;}};
}
const router={app,capturedAt:"2026-11-30T18:14:45Z",receipts:[
	{guid:guid(2),repository:41,installation:20,event:"issues",disposition:"done"},
	{guid:guid(3),repository:40,installation:20,event:"issues",disposition:"ignored"},
	{guid:guid(4),repository:40,installation:20,event:"issues",disposition:"held"},
	{guid:guid(5),repository:40,installation:20,event:"issues",disposition:"retryable"},
]};
const plan=(coverage:unknown,allow:Array<{guid:string;attemptId:string}>=[{guid:guid(1),attemptId:large}])=>{
	const compared=reconcileDeliveryWindow(coverage,router);
	return {version:1,operation:randomUUID(),app,coverageDigest:compared.coverageDigest,routerDigest:compared.routerDigest,allow};
};

test("two-pass Link scan preserves literal 64-bit attempt IDs and complete half-open coverage",async()=>{
	const provider=fake();
	const coverage=await scanDeliveryWindow(window,provider.request,now);
	assert.equal(coverage.complete,true,coverage.reason??undefined);
	assert.equal(provider.pages,4);
	assert(coverage.passes.every(pass=>pass.witnessFound));
	assert.deepEqual(completeDeliveryCoverage(coverage),coverage);
	assert.equal(coverage.attempts.find(row=>row.guid===guid(1))?.attemptId,large);
	assert.equal(coverage.attempts.some(row=>row.guid===guid(7)),true);
	assert.equal(coverage.laterAttempts.length,0);
	assert(!JSON.stringify(coverage).includes("fictional"));
	assert.equal(provider.calls.filter(call=>call.includes("cursor=opaque%2B%2F%3D1")).length,2);
	assert(!provider.calls.some(call=>new URL(call.slice(4)).searchParams.has("page")));
	const byGuid=new Map(reconcileDeliveryWindow(coverage,router).decisions.map(row=>[row.guid,row]));
	assert.equal(byGuid.get(guid(1))?.disposition,"eligible_for_operator_replay");
	assert.equal(byGuid.get(guid(2))?.disposition,"done");
	assert.equal(byGuid.get(guid(3))?.disposition,"ignored");
	assert.equal(byGuid.get(guid(4))?.disposition,"held");
	assert.equal(byGuid.get(guid(5))?.disposition,"needs_reconciliation");
	assert.equal(byGuid.get(guid(6))?.disposition,"needs_reconciliation");
	assert.equal(byGuid.has(guid(7)),false);
});

test("missing witness, moving result, page and time cap, and malformed or hostile Links remain incomplete",async()=>{
	const source=fake();
	assert.equal((await scanDeliveryWindow({...window,maxPages:1},source.request,now)).complete,false);
	assert.equal((await scanDeliveryWindow(window,async()=>report([held]),now)).complete,false);
	let resumed=current;
	const late=await scanDeliveryWindow(window,async()=>{
		resumed+=window.maxPages*5000;
		return report([held],"next-opaque");
	},()=>resumed);
	assert.equal(late.complete,false);
	assert.match(late.reason??"",/time cap/);
	let headed=0;
	const moving=await scanDeliveryWindow(window,async()=>report([
		...(++headed===1?[held]:[retry,held]),witness,
	]),now);
	assert.equal(moving.complete,false);
	assert.match(moving.reason??"",/changed/);
	const links=[
		'<https://example.test/app/hook/deliveries?cursor=x>; rel="next"',
		'<https://api.github.com/app/hook/deliveries/100?cursor=x>; rel="next"',
		'<http://api.github.com/app/hook/deliveries?cursor=x>; rel="next"',
		'<https://api.github.com/app/hook/deliveries?page=2>; rel="next"',
		'<https://api.github.com/app/hook/deliveries?cursor=x&cursor=y>; rel="next"',
		'<https://api.github.com/app/hook/deliveries?cursor=x>; rel="next",',
		'broken Link header',
	];
	for (const link of links) {
		assert.throws(()=>nextDeliveryCursor(link));
		const result=await scanDeliveryWindow(window,async()=>new Response("["+held+"]",{headers:{link}}),now);
		assert.equal(result.complete,false);
	}
	const loop=await scanDeliveryWindow(window,async()=>report([held],"loop"),now);
	assert.match(loop.reason??"",/repeated/);
	const invalid=await scanDeliveryWindow(window,async()=>report([provider(1,"2026-11-30T18:00:00Z","1e19"),witness]),now);
	assert.equal(invalid.complete,false);
});

test("a complete zero window is distinguishable from missing coverage",async()=>{
	const coverage=await scanDeliveryWindow(window,async()=>report([witness]),now);
	assert.equal(coverage.complete,true);
	assert.deepEqual(coverage.attempts,[]);
	assert.deepEqual(reconcileDeliveryWindow(coverage,router).decisions,[]);
	const open=await scanDeliveryWindow(window,async()=>assert.fail("overlap must close"),()=>Date.parse("2026-11-30T18:09:00Z"));
	assert.equal(open.complete,false);
	assert.throws(()=>reconcileDeliveryWindow(open,router),/incomplete/);
});

test("only an eligible explicit 64-bit ID may be posted once and later attempts outside the overlap prevent replay",async t=>{
	const dir=await mkdtemp(join(tmpdir(),"jam-delivery-journal-"));
	t.after(()=>rm(dir,{recursive:true,force:true}));
	const path=join(dir,"replay.sqlite");
	const source=fake();
	const coverage=await scanDeliveryWindow(window,source.request,now);
	const approved=plan(coverage);
	let journal=new DeliveryReplayJournal(path);
	const run=(selected:unknown=approved)=>replayDeliveryWindow({coverage,journal,router,plan:selected,request:source.request,now});
	await assert.rejects(run({...approved,allow:[{guid:guid(2),attemptId:"102"}]}),/ineligible/);
	await assert.rejects(run({...approved,allow:[{guid:guid(1),attemptId:"900719925474099530"}]}),/ineligible/);
	assert.deepEqual(source.posted,[]);
	source.loseReply();
	assert.equal((await run())[0]?.disposition,"uncertain_do_not_repeat");
	assert.deepEqual(source.posted,["/app/hook/deliveries/"+large+"/attempts"]);
	journal.close();
	journal=new DeliveryReplayJournal(path);
	t.after(()=>journal.close());
	assert.equal((await run())[0]?.disposition,"already_requested_reconcile");
	assert.deepEqual(source.posted,["/app/hook/deliveries/"+large+"/attempts"]);
	source.seeLater();
	const reconciled=(await run())[0];
	assert.equal(reconciled?.disposition,"later_attempt_observed");
	assert.equal(reconciled?.observed?.[0]?.attemptId,"900719925474099532");
	assert.deepEqual(source.posted,["/app/hook/deliveries/"+large+"/attempts"]);
	await assert.rejects(run({...approved,operation:randomUUID()}),/different replay authorization/);
});
