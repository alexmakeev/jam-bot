import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { orderJsonFields } from "./continuous-task.js";

const origin = "https://api.github.com";
const deliveries = "/app/hook/deliveries";
const guid = z.uuid().transform(value => value.toLowerCase());
const attemptId = z.string().regex(/^[1-9][0-9]{0,19}$/).refine(value => BigInt(value) <= 18_446_744_073_709_551_615n);
const positive = z.int().positive();
const utcSecond = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/).refine(value =>
	Number.isFinite(Date.parse(value)) && new Date(value).toISOString().replace(".000Z","Z")===value);
const iso = z.iso.datetime();

export const windowSchema = z.strictObject({
	app: positive,
	startInclusive: utcSecond,
	endExclusive: utcSecond,
	overlapSeconds: z.int().min(1).max(900),
	witness: z.strictObject({guid,attemptId,deliveredAt:iso}),
	maxPages: z.int().min(1).max(100).default(30),
	budgetMs: z.int().min(500).max(120_000).default(45_000),
});
export type DeliveryWindow=z.infer<typeof windowSchema>;
type Request=(url:URL,method:"GET"|"POST",signal:AbortSignal)=>Promise<Response>;
const timestamp=(value:string)=>Date.parse(value);
const hash=(value:unknown)=>createHash("sha256").update(JSON.stringify(value,orderJsonFields)).digest("hex");
const date=(ms:number)=>new Date(ms).toISOString();

const metadataSchema=z.strictObject({
	attemptId,guid,deliveredAt:iso,
	installation:positive.nullable(),
	repository:positive.nullable(),
	event:z.string().regex(/^[a-z_]{2,100}$/),
	action:z.string().regex(/^[a-z_]{1,100}$/).nullable(),
	statusCode:z.union([z.literal(0),z.int().min(100).max(599)]).nullable(),
	redelivery:z.boolean(),
});
export type DeliveryAttempt=z.infer<typeof metadataSchema>;

const providerRecord=z.object({
	id:attemptId,guid,delivered_at:iso,redelivery:z.boolean(),
	installation_id:positive.nullable(),repository_id:positive.nullable(),
	event:z.string().regex(/^[a-z_]{2,100}$/),action:z.string().regex(/^[a-z_]{1,100}$/).nullable(),
	status_code:z.union([z.literal(0),z.int().min(100).max(599)]).nullable(),
});

function exactDeliveryRows(json:string) {
	type Reviver=(key:string,value:unknown,context?:{source?:string})=>unknown;
	const parse=JSON.parse as (input:string,reviver:Reviver)=>unknown;
	const values=parse(json,(key,value,context)=>{
		if (key!=="id" || typeof value!=="number") return value;
		if (!context?.source) throw Error("Runtime cannot preserve GitHub delivery attempt IDs");
		return context.source;
	});
	return z.array(providerRecord).max(100).parse(values).map((item):DeliveryAttempt=>({
		attemptId:item.id,guid:item.guid,deliveredAt:date(timestamp(item.delivered_at)),redelivery:item.redelivery,
		installation:item.installation_id,repository:item.repository_id,event:item.event,action:item.action,statusCode:item.status_code,
	}));
}

export function nextDeliveryCursor(link:string|null) {
	if (link===null) return;
	const relations=new Set<string>();
	let next:URL|undefined;
	let remaining=link.trim();
	while (remaining) {
		const match=/^<([^<>]+)>\s*;\s*rel="(next|prev|first|last)"\s*(,\s*|$)/.exec(remaining);
		if (!match) throw Error("Malformed GitHub delivery pagination Link");
		const [,location,relation,comma]=match;
		const url=new URL(location!);
		const keys=[...url.searchParams.keys()];
		if (url.origin!==origin || url.pathname!==deliveries || url.hash || url.username || url.password ||
			keys.some(key=>key!=="per_page" && key!=="cursor") ||
			new Set(keys).size!==keys.length || (url.searchParams.has("per_page") && url.searchParams.get("per_page")!=="100") ||
			relations.has(relation!))
			throw Error("GitHub delivery pagination left the allowed cursor route");
		relations.add(relation!);
		if (relation==="next") {
			const cursor=url.searchParams.get("cursor");
			if (!cursor || cursor.length>2048 || /[\r\n\0]/.test(cursor)) throw Error("GitHub delivery next Link has no cursor");
			next=url;
		}
		remaining=remaining.slice(match[0].length);
		if (comma?.startsWith(",") && !remaining) throw Error("Malformed GitHub delivery pagination Link");
	}
	if (!relations.size) throw Error("Malformed GitHub delivery pagination Link");
	return next;
}

async function boundedBody(response:Response) {
	const reader=response.body?.getReader();
	if (!reader) throw Error("GitHub delivery metadata is missing");
	const decoder=new TextDecoder("utf-8",{fatal:true});
	let body="", size=0;
	try {
		for (;;) {
			const {value,done}=await reader.read();
			if (done) return body+decoder.decode();
			if ((size+=value.length)>1024*1024) throw Error("GitHub delivery metadata page exceeds its size limit");
			body+=decoder.decode(value,{stream:true});
		}
	} finally { await reader.cancel().catch(()=>{}); }
}

const passSchema = z.strictObject({
	pages:z.int().nonnegative(),
	seen:z.int().nonnegative(),
	latest:iso.nullable(),
	oldest:iso.nullable(),
	witnessFound:z.boolean(),
});
const coverageSchema=z.strictObject({
	version:z.literal(1),
	window:windowSchema,
	coveredStartInclusive:iso,
	coveredEndExclusive:iso,
	passes:z.array(passSchema).max(2),
	attempts:z.array(metadataSchema).max(10000),
	laterAttempts:z.array(metadataSchema).max(10000),
	complete:z.boolean(),
	reason:z.string().nullable(),
	digest:z.string().regex(/^[a-f0-9]{64}$/),
});
export type DeliveryCoverage=z.infer<typeof coverageSchema>;
type Pass=z.infer<typeof passSchema>;
const compareAttempt=(a:DeliveryAttempt,b:DeliveryAttempt)=>a.attemptId.length-b.attemptId.length ||
	(a.attemptId<b.attemptId?-1:a.attemptId>b.attemptId?1:0);
const sortAttempts=(attempts:DeliveryAttempt[])=>attempts.sort((a,b)=>timestamp(a.deliveredAt)-timestamp(b.deliveredAt)||compareAttempt(a,b));
const exactAttempt=(a:DeliveryAttempt,b:DeliveryAttempt)=>hash(a)===hash(b);

export async function scanDeliveryWindow(value:unknown,request:Request,now=Date.now,watch:ReadonlySet<string> = new Set()):Promise<DeliveryCoverage> {
	const window=windowSchema.parse(value);
	const start=timestamp(window.startInclusive), end=timestamp(window.endExclusive), overlap=window.overlapSeconds*1000;
	if (start>=end || end-start>6*60*60_000 || timestamp(window.witness.deliveredAt)>start-overlap)
		throw Error("Invalid bounded delivery window or pre-window witness");
	const coveredStartInclusive=date(start-overlap), coveredEndExclusive=date(end+overlap);
	const passes:Pass[]=[];
	let attempts:DeliveryAttempt[]=[], laterAttempts:DeliveryAttempt[]=[];
	const report=(complete:boolean,reason:string|null):DeliveryCoverage=>{
		const fields={version:1 as const,window,coveredStartInclusive,coveredEndExclusive,passes,attempts,laterAttempts,complete,reason};
		return {...fields,digest:hash(fields)};
	};
	if (now()<end+overlap) return report(false,"The post-window overlap has not closed");
	const deadline=now()+window.budgetMs;
	const onePass=async()=>{
		const state:Pass={pages:0,seen:0,latest:null,oldest:null,witnessFound:false};
		passes.push(state);
		const observed=new Map<string,DeliveryAttempt>();
		const cursors=new Set<string>();
		let url:URL|undefined=new URL(deliveries+"?per_page=100",origin);
		while (url && !state.witnessFound) {
			if (++state.pages>window.maxPages) throw Error("Delivery page cap reached before the anchor");
			const remaining=deadline-now();
			if (remaining<=0) throw Error("Delivery scan time cap reached before the anchor");
			const response=await request(url,"GET",AbortSignal.timeout(Math.max(1,remaining)));
			if (response.status!==200 || response.redirected) throw Error("GitHub did not return an allowed delivery page");
			const rows=exactDeliveryRows(await boundedBody(response));
			let unique=0;
			for (const row of rows) {
				const previous=observed.get(row.attemptId);
				if (previous) {
					if (!exactAttempt(previous,row)) throw Error("GitHub repeated a conflicting delivery attempt");
					continue;
				}
				const time=timestamp(row.deliveredAt);
				if (state.oldest && time>timestamp(state.oldest)) throw Error("GitHub delivery pages do not provide chronological coverage");
				observed.set(row.attemptId,row);
				state.latest??=row.deliveredAt;
				state.oldest=row.deliveredAt;
				state.seen++;
				unique++;
				if (row.attemptId===window.witness.attemptId) {
					if (row.guid!==window.witness.guid || time!==timestamp(window.witness.deliveredAt))
						throw Error("GitHub delivery witness changed");
					state.witnessFound=true;
				}
			}
			url=nextDeliveryCursor(response.headers.get("link"));
			if (url) {
				const cursor=url.searchParams.get("cursor")!;
				if (cursors.has(cursor) || unique===0) throw Error("GitHub repeated a delivery cursor or empty page");
				cursors.add(cursor);
			}
		}
		if (!state.witnessFound) throw Error("GitHub did not expose the required pre-window delivery witness");
		const rows=sortAttempts([...observed.values()]);
		return {
			inside: rows.filter(row=>timestamp(row.deliveredAt)>=start-overlap && timestamp(row.deliveredAt)<end+overlap),
			later: rows.filter(row=>timestamp(row.deliveredAt)>=end+overlap && watch.has(row.guid)),
		};
	};
	try {
		const first=await onePass();
		attempts=first.inside;
		laterAttempts=first.later;
		const overlapPass=await onePass();
		if (JSON.stringify(first)!==JSON.stringify(overlapPass))
			return report(false,"GitHub delivery coverage changed across the two overlapping scans");
		return report(true,null);
	} catch (error) {
		// Do not export header strings, cursors, server response data or transport details.
		const message=error instanceof Error ? error.message : "";
		const summary=/^(?:Delivery (?:page|scan)|GitHub (?:did not|repeated|delivery|Delivery)|Malformed GitHub|Runtime cannot)/.test(message)
			? message : "GitHub delivery metadata could not be verified";
		return report(false,summary);
	}
}

const durableRow=z.strictObject({
	guid,repository:positive.nullable(),installation:positive.nullable(),
	event:z.string().regex(/^[a-z_]{2,100}$/),
	disposition:z.enum(["done","ignored","held","retryable","conflict"]),
});
export const deliveryRouterSchema=z.strictObject({
	app:positive,
	capturedAt:iso,
	receipts:z.array(durableRow).max(20000),
});
export type DeliveryRouter=z.infer<typeof deliveryRouterSchema>;
const selected=z.strictObject({guid,attemptId});
export const replayPlanSchema=z.strictObject({
	version:z.literal(1),operation:z.uuid(),app:positive,
	coverageDigest:z.string().regex(/^[a-f0-9]{64}$/),routerDigest:z.string().regex(/^[a-f0-9]{64}$/),
	allow:z.array(selected).max(50),
});

export function completeDeliveryCoverage(value:unknown) {
	const parsed=coverageSchema.parse(value);
	const {digest,...fields}=parsed;
	if (!parsed.complete || parsed.reason!==null || parsed.passes.length!==2 ||
		!parsed.passes.every(pass=>pass.witnessFound) || digest!==hash(fields))
		throw Error("Delivery window is incomplete or its coverage receipt changed");
	return parsed;
}

function authorizedAttempts(coverage:DeliveryCoverage,router:DeliveryRouter) {
	if (router.app!==coverage.window.app) throw Error("Router receipt belongs to another GitHub App");
	const byGuid=new Map(router.receipts.map(item=>[item.guid,item]));
	if (byGuid.size!==router.receipts.length) throw Error("Router receipt contains a repeated delivery GUID");
	const admitted=new Map<string,DeliveryAttempt[]>();
	const begin=timestamp(coverage.window.startInclusive), end=timestamp(coverage.window.endExclusive);
	for (const row of coverage.attempts) {
		const group=admitted.get(row.guid)??[];
		group.push(row);
		admitted.set(row.guid,group);
	}
	const decisions=[];
	for (const [current,rows] of admitted) {
		const inner=rows.filter(item=>timestamp(item.deliveredAt)>=begin && timestamp(item.deliveredAt)<end);
		if (!inner.length) continue;
		const row=inner[0]!;
		const durable=byGuid.get(current);
		const same=(item:{event:string;installation:number|null;repository:number|null})=>
			item.event===row.event && item.installation===row.installation && item.repository===row.repository;
		const ambiguous=rows.some(item=>!same(item)) || (durable && !same(durable));
		const initial=rows.filter(item=>!item.redelivery);
		const accepted=rows.some(item=>item.statusCode!==null && item.statusCode>=200 && item.statusCode<300);
		const candidate=!ambiguous && !durable && !accepted && rows.length===1 && initial.length===1 &&
			initial[0]===row && row.installation!==null && row.repository!==null &&
			(row.statusCode===0 || (row.statusCode!==null && row.statusCode>=300)) &&
			["issues","issue_comment","issue_dependencies"].includes(row.event);
		decisions.push({
			guid:current,attemptIds:rows.map(item=>item.attemptId),repository:row.repository,installation:row.installation,event:row.event,
			disposition:ambiguous || durable?.disposition==="conflict" || durable?.disposition==="retryable" ? "needs_reconciliation" :
				durable?.disposition ?? (candidate ? "eligible_for_operator_replay" : "needs_reconciliation"),
			...(candidate ? {attemptId:row.attemptId} : {}),
		});
	}
	return decisions.sort((a,b)=>a.guid.localeCompare(b.guid));
}

export function reconcileDeliveryWindow(coverage:unknown,router:unknown) {
	const receipt=completeDeliveryCoverage(coverage);
	const durable=deliveryRouterSchema.parse(router);
	return {app:receipt.window.app,coverageDigest:receipt.digest,routerDigest:hash(durable),decisions:authorizedAttempts(receipt,durable)};
}

export class DeliveryReplayJournal {
	private readonly db: DatabaseSync;
	constructor(path:string) {
		this.db=new DatabaseSync(path);
		this.db.exec(`PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;
			CREATE TABLE IF NOT EXISTS app_delivery_replay (
				app INTEGER NOT NULL,guid TEXT NOT NULL,attemptId TEXT NOT NULL,operation TEXT NOT NULL,
				state TEXT NOT NULL CHECK(state IN ('requested','accepted','uncertain')),
				PRIMARY KEY(app,guid)
			)`);
	}
	close() { this.db.close(); }
	search(app:number,delivery:string) {
		return this.db.prepare("SELECT attemptId,operation,state FROM app_delivery_replay WHERE app=? AND guid=?").get(app,delivery);
	}
	claim(app:number,delivery:string,id:string,operation:string) {
		return this.db.prepare("INSERT OR IGNORE INTO app_delivery_replay VALUES (?,?,?,?,'requested')")
			.run(app,delivery,id,operation).changes===1;
	}
	settle(app:number,delivery:string,operation:string,state:"accepted"|"uncertain") {
		this.db.prepare("UPDATE app_delivery_replay SET state=? WHERE app=? AND guid=? AND operation=? AND state='requested'")
			.run(state,app,delivery,operation);
	}
}

export async function replayDeliveryWindow(options:{
	plan:unknown; coverage:unknown; router:unknown; journal:DeliveryReplayJournal; request:Request; now?:()=>number;
}) {
	const plan=replayPlanSchema.parse(options.plan);
	const coverage=completeDeliveryCoverage(options.coverage);
	const router=deliveryRouterSchema.parse(options.router);
	const compared=reconcileDeliveryWindow(coverage,router);
	if (plan.app!==compared.app || plan.coverageDigest!==compared.coverageDigest || plan.routerDigest!==compared.routerDigest ||
		new Set(plan.allow.map(item=>item.guid)).size!==plan.allow.length)
		throw Error("Replay plan differs from the complete authorized window and router receipts");
	const eligible=new Map(compared.decisions.filter(item=>item.disposition==="eligible_for_operator_replay").map(item=>[item.guid,item.attemptId]));
	if (plan.allow.some(item=>eligible.get(item.guid)!==item.attemptId))
		throw Error("Replay plan includes an ineligible or mismatched GitHub delivery attempt");
	if (!plan.allow.length) return [];
	const clock=options.now??Date.now;
	const capture=timestamp(router.capturedAt);
	if (capture>clock()+1000 || clock()-capture>10*60_000)
		throw Error("Replay requires a current durable router receipt export");
	const current=await scanDeliveryWindow(coverage.window,options.request,clock,new Set(plan.allow.map(item=>item.guid)));
	if (!current.complete) throw Error("A fresh complete delivery scan is required before replay");
	const checked=plan.allow.map(item=>{
		const previous=options.journal.search(plan.app,item.guid);
		if (previous && (previous.attemptId!==item.attemptId || previous.operation!==plan.operation))
			throw Error("Delivery already belongs to a different replay authorization");
		const original=coverage.attempts.find(row=>row.attemptId===item.attemptId)!;
		const observations=[...current.attempts,...current.laterAttempts].filter(row=>row.guid===item.guid);
		const live=observations.find(row=>row.attemptId===item.attemptId);
		if (!live || !exactAttempt(live,original)) throw Error("Approved original GitHub delivery attempt changed");
		const later=observations.filter(row=>row.attemptId!==item.attemptId);
		if (later.some(row=>!row.redelivery || row.event!==original.event || row.repository!==original.repository ||
			row.installation!==original.installation || timestamp(row.deliveredAt)<timestamp(original.deliveredAt)))
			throw Error("Provider returned inconsistent later attempts for the selected delivery");
		return {item,previous,later};
	});
	const results:Array<z.infer<typeof selected> & {
		disposition:string;
		observed?:Pick<DeliveryAttempt,"attemptId"|"deliveredAt"|"statusCode">[];
	}>=[];
	for (const {item,previous,later} of checked) {
		if (later.length) {
			results.push({...item,disposition:"later_attempt_observed",
				observed:later.map(row=>({attemptId:row.attemptId,deliveredAt:row.deliveredAt,statusCode:row.statusCode}))});
			continue;
		}
		if (previous || !options.journal.claim(plan.app,item.guid,item.attemptId,plan.operation)) {
			results.push({...item,disposition:"already_requested_reconcile"});
			continue;
		}
		let state:"accepted"|"uncertain"="uncertain";
		try {
			const reply=await options.request(new URL(deliveries+"/"+item.attemptId+"/attempts",origin),"POST",AbortSignal.timeout(7500));
			if (reply.status===202 && !reply.redirected) state="accepted";
			await reply.body?.cancel().catch(()=>{});
		} catch {
			// An ambiguous provider response can already have scheduled the redelivery.
		}
		options.journal.settle(plan.app,item.guid,plan.operation,state);
		results.push({...item,disposition:state==="accepted"?"requested_awaiting_receipt":"uncertain_do_not_repeat"});
	}
	return results;
}
