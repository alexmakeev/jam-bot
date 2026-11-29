import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
	bodyDigest, deliveryReply, open, ownershipReply, repositoryScope, scopeMatches, seal, validSignature,
	type Query, type RepositoryScope, type Wire,
} from "./shared-app-owner.js";

type Peer = { server: string; endpoint: string; secret: string };
type Mapping = { server: string; generation: number };
type Phase = "received" | "pending" | "requested" | "held" | "done";
type Row = {
	delivery: string; repo: number; event: string; digest: string; phase: Phase; reason: string;
	attempts: number; requests: number; created: number; next: number; signature: string; conflicts: number; target: string | null; generation: number | null;
};
type Evidence = { status: number; reason: string };
type Route = { mapping: Mapping; ready?: boolean } | { reason: "unassigned" | "ambiguous" | "incomplete" };

const actions = {
	issues: ["opened", "typed", "closed"],
	issue_comment: ["created"],
	issue_dependencies: ["blocked_by_added", "blocked_by_removed", "blocking_added", "blocking_removed"],
};
const events = z.enum(["issues", "issue_comment", "issue_dependencies"]);
const eventBody = z.object({
	action: z.string(),
	installation: z.object({ id: z.number(), app_id: z.number().optional() }),
	repository: z.object({ id: z.number(), owner: z.object({ id: z.number() }) }),
});

export type RouterOptions = {
	path: string;
	connection: Omit<RepositoryScope, "repo">;
	rosterVersion: string;
	peers: readonly Peer[];
	webhookSecret: string;
	exchange: (peer: Readonly<Peer>, message: Wire, signal: AbortSignal) => Promise<unknown>;
	allowsRepo?: (repo: number) => boolean;
	now?: () => number;
	deadlineMs?: number;
	retryMs?: number;
	retentionMs?: number;
	maxAttempts?: number;
};

export class SharedAppRouter {
	private readonly db: DatabaseSync;
	private readonly writer: DatabaseSync;
	private readonly options: RouterOptions;
	private readonly byServer: Map<string, Peer>;
	private readonly discoveries = new Map<number, Promise<Route>>();
	private readonly deliveries = new Map<string, Promise<Evidence>>();
	private readonly now: () => number;
	private readonly deadlineMs: number;
	private readonly retryMs: number;
	private readonly retentionMs: number;
	private readonly maxAttempts: number;
	private retrying = false;

	constructor(options: RouterOptions) {
		this.options = { ...options, connection: { ...options.connection } };
		this.now = options.now ?? Date.now;
		this.deadlineMs = options.deadlineMs ?? 2500;
		this.retryMs = options.retryMs ?? 5000;
		this.retentionMs = options.retentionMs ?? 48 * 60 * 60 * 1000;
		this.maxAttempts = options.maxAttempts ?? 8;
		repositoryScope.parse({ ...options.connection, repo: 1 });
		this.byServer = new Map(options.peers.map(peer => [z.uuid().parse(peer.server), { ...peer }]));
		const peers = [...this.byServer.values()];
		if (!options.rosterVersion || options.rosterVersion.length > 128 || peers.length !== options.peers.length || !peers.length ||
			new Set(peers.map(peer => new URL(peer.endpoint).href)).size !== peers.length ||
			new Set(peers.map(peer => peer.secret)).size !== peers.length ||
			peers.some(peer => peer.secret.length < 32 || peer.secret === options.webhookSecret))
			throw Error("Invalid frozen peer roster");
		if (![this.deadlineMs, this.retryMs, this.retentionMs, this.maxAttempts].every(value => Number.isSafeInteger(value) && value > 0) ||
			this.deadlineMs > 4000 || this.retentionMs > 72 * 60 * 60 * 1000 || options.webhookSecret.length < 32)
			throw Error("Invalid shared router limits");

		this.writer = new DatabaseSync(options.path + ".owner");
		let database: DatabaseSync | undefined;
		try {
			this.writer.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
			database = new DatabaseSync(options.path);
			this.db = database;
			this.db.exec(`
				PRAGMA busy_timeout=3000;
				PRAGMA journal_mode=WAL;
				PRAGMA synchronous=FULL;
				CREATE TABLE IF NOT EXISTS configuration(version TEXT PRIMARY KEY);
				CREATE TABLE IF NOT EXISTS owners(repo INTEGER PRIMARY KEY,server TEXT NOT NULL,generation INTEGER NOT NULL);
				CREATE TABLE IF NOT EXISTS receipts(
					delivery TEXT PRIMARY KEY,repo INTEGER NOT NULL,event TEXT NOT NULL,digest TEXT NOT NULL,
					phase TEXT NOT NULL,reason TEXT NOT NULL,signature TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,
					requests INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL,next INTEGER NOT NULL,
					conflicts INTEGER NOT NULL DEFAULT 0,target TEXT,generation INTEGER
				);
				CREATE INDEX IF NOT EXISTS receipt_retry ON receipts(phase,next);
			`);
			if (!this.db.prepare("PRAGMA table_info(receipts)").all().some(col => col.name === "signature"))
				throw Error("Existing router receipt schema requires a reviewed migration");
			const version = JSON.stringify({
				connection: repositoryScope.omit({ repo: true }).parse(options.connection),
				roster: options.rosterVersion,
				peers: peers.map(peer => [peer.server, new URL(peer.endpoint).href]).sort(),
			});
			this.db.exec("BEGIN IMMEDIATE");
			const saved = this.db.prepare("SELECT version FROM configuration").get();
			if (saved && saved.version !== version) throw Error("Shared router configuration differs from the durable roster");
			if (!saved) this.db.prepare("INSERT INTO configuration VALUES (?)").run(version);
			this.db.exec("COMMIT");
		} catch (error) {
			database?.close();
			this.writer.close();
			throw error;
		}
	}

	close() {
		if (this.deliveries.size || this.discoveries.size || this.retrying) throw Error("Drain active deliveries before closing the router");
		this.db.close();
		this.writer.close();
	}

	private mapping(repo: number) {
		return this.db.prepare("SELECT server,generation FROM owners WHERE repo=?").get(repo) as Mapping | undefined;
	}

	receipt(delivery: string) {
		return this.db.prepare("SELECT * FROM receipts WHERE delivery=?").get(delivery) as Row | undefined;
	}

	reviewReceipts(limit = 20) {
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw Error("Invalid receipt review limit");
		return this.db.prepare("SELECT * FROM receipts WHERE phase='held' OR conflicts>0 ORDER BY created,delivery LIMIT ?")
			.all(limit) as Row[];
	}

	private scopedChange(delivery: string, phase: Phase, reason: string, next: number) {
		this.db.prepare("UPDATE receipts SET phase=?,reason=?,next=? WHERE delivery=? AND phase='received'")
			.run(phase, reason, next, delivery);
	}

	private async deadline<T>(run: (signal: AbortSignal) => Promise<T>) {
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => {
						controller.abort();
						reject(Error("Shared router request timed out"));
					}, this.deadlineMs);
				}),
				run(controller.signal),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	private async ask(peer: Peer, message: Query) {
		return this.deadline(signal => this.options.exchange(peer, seal(peer.secret, "request", message), signal));
	}

	private discover(scope: RepositoryScope) {
		const cached = this.discoveries.get(scope.repo);
		if (cached) return cached;
		const pending = this.lookup(scope).finally(() => this.discoveries.delete(scope.repo));
		this.discoveries.set(scope.repo, pending);
		return pending;
	}

	private async lookup(scope: RepositoryScope): Promise<Route> {
		const replies = await Promise.allSettled([...this.byServer.values()].map(async peer => {
			const nonce = randomUUID();
			const raw = await this.ask(peer, { kind: "lookup", server: peer.server, scope, nonce, roster: this.options.rosterVersion });
			const reply = open(peer.secret, "reply", raw, ownershipReply);
			if (reply.server !== peer.server || reply.nonce !== nonce || reply.roster !== this.options.rosterVersion || !scopeMatches(reply.scope, scope))
				throw Error("Unbound ownership lookup reply");
			return reply;
		}));
		const claims = replies.flatMap(reply =>
			reply.status === "fulfilled" && reply.value.status === "owned" ? [reply.value] : [],
		);
		if (claims.length > 1) return { reason: "ambiguous" };
		if (replies.some(reply => reply.status === "rejected" || reply.value.status === "indeterminate"))
			return { reason: "incomplete" };
		const claim = claims[0];
		if (!claim) return { reason: "unassigned" };
		this.db.prepare("INSERT INTO owners VALUES (?,?,?) ON CONFLICT(repo) DO NOTHING")
			.run(scope.repo, claim.server, claim.generation);
		const mapping = this.mapping(scope.repo);
		if (!mapping || mapping.server !== claim.server || mapping.generation !== claim.generation)
			return { reason: "ambiguous" };
		return { mapping, ready: claim.ready };
	}

	async accept(deliveryId: string, event: string, signature: string, body: Uint8Array): Promise<Evidence> {
		const delivery = deliveryId.toLowerCase();
		if (body.byteLength > 2 * 1024 * 1024) return { status: 413, reason: "body_limit" };
		const bytes = Buffer.from(body);
		if (!validSignature(this.options.webhookSecret, bytes, signature)) return { status: 403, reason: "signature" };
		if (!z.uuid().safeParse(delivery).success) return { status: 400, reason: "delivery_id" };
		const kind = events.safeParse(event);
		if (!kind.success) return { status: 501, reason: "unsupported_event" };
		let parsed: z.infer<typeof eventBody>;
		try {
			parsed = eventBody.parse(JSON.parse(bytes.toString("utf8")));
		} catch {
			return { status: 400, reason: "payload" };
		}
		const scope = repositoryScope.safeParse({ ...this.options.connection, repo: parsed.repository.id });
		if (!scope.success || scope.data.installation !== parsed.installation.id || scope.data.account !== parsed.repository.owner.id ||
			(parsed.installation.app_id !== undefined && scope.data.app !== parsed.installation.app_id))
			return { status: 403, reason: "connection" };
		if (!(actions[kind.data] as string[]).includes(parsed.action)) return { status: 501, reason: "unsupported_action" };
		const digest = bodyDigest(bytes);
		const now = this.now();
		this.db.prepare("INSERT OR IGNORE INTO receipts(delivery,repo,event,digest,signature,phase,reason,created,next) VALUES (?,?,?,?,?,'received','new',?,?)")
			.run(delivery, scope.data.repo, kind.data, digest, signature, now, now);
		const row = this.receipt(delivery)!;
		if (row.digest !== digest || row.signature !== signature || row.event !== kind.data || row.repo !== scope.data.repo) {
			this.db.prepare(`UPDATE receipts SET conflicts=conflicts+1,
				phase=CASE WHEN phase='done' THEN phase ELSE 'held' END,
				reason=CASE WHEN phase='done' THEN reason ELSE 'receipt_conflict' END WHERE delivery=?`).run(delivery);
			return { status: 409, reason: "receipt_conflict" };
		}
		if (row.phase === "done") return { status: 202, reason: row.reason };
		if (row.phase === "held") return { status: 409, reason: row.reason };
		const active = this.deliveries.get(delivery);
		if (active) return active;
		if (now - row.created >= this.retentionMs || row.attempts >= this.maxAttempts) {
			this.db.prepare("UPDATE receipts SET phase='held',reason='retry_expired' WHERE delivery=?").run(delivery);
			return { status: 409, reason: "retry_expired" };
		}
		if (this.deliveries.size >= 32) return { status: 503, reason: "saturated" };
		if (row.phase === "pending" && now < row.next) return { status: 503, reason: row.reason };
		this.db.prepare("UPDATE receipts SET phase='received',attempts=attempts+1 WHERE delivery=?").run(delivery);
		const pending = this.dispatch(scope.data, row, kind.data, bytes, deliveryId, signature).finally(() => this.deliveries.delete(delivery));
		this.deliveries.set(delivery, pending);
		return pending;
	}

	private async dispatch(scope: RepositoryScope, row: Row, event: z.infer<typeof events>, bytes: Buffer, providerDelivery: string, providerSignature: string): Promise<Evidence> {
		const stored = this.mapping(scope.repo);
		const pending = (reason: string) => {
			this.scopedChange(row.delivery, "pending", reason, this.now() + this.delay(row.attempts));
			return { status: 503, reason };
		};
		const hold = (reason: string) => {
			this.scopedChange(row.delivery, "held", reason, this.now());
			return { status: 409, reason };
		};
		if (this.options.allowsRepo && !this.options.allowsRepo(scope.repo)) return pending("grant_unverified");
		const route: Route = stored ? { mapping: stored } : await this.discover(scope);
		if (this.receipt(row.delivery)?.phase === "held") return { status: 409, reason: "receipt_conflict" };
		if ("reason" in route) return route.reason === "incomplete" ? pending(route.reason) : hold(route.reason);
		const { server, generation } = route.mapping;
		const peer = this.byServer.get(server);
		if (!peer || (row.target !== null && (row.target !== server || row.generation !== generation)))
			return hold("stale_owner");
		this.db.prepare("UPDATE receipts SET target=?,generation=? WHERE delivery=? AND phase='received'")
			.run(server, generation, row.delivery);
		if (route.ready === false) return pending("owner_unavailable");
		try {
			const nonce = randomUUID();
			const raw = await this.ask(peer, {
				kind: "forward", server, nonce, roster: this.options.rosterVersion, scope, generation, event, delivery: row.delivery,
				digest: row.digest, body: bytes.toString("base64"), providerDelivery, providerSignature,
			});
			const reply = open(peer.secret, "reply", raw, deliveryReply);
			if (reply.server !== server || reply.nonce !== nonce || reply.roster !== this.options.rosterVersion || reply.generation !== generation ||
				reply.delivery !== row.delivery || reply.digest !== row.digest || reply.event !== event || reply.providerSignature !== providerSignature ||
				!scopeMatches(reply.scope, scope)) return pending("receipt_unverified");
			if (reply.status === "stale" || reply.status === "conflict") return hold(reply.status);
			if (reply.status === "unavailable") return pending("owner_unavailable");
			this.scopedChange(row.delivery, "done", reply.status, this.now());
			if (this.receipt(row.delivery)?.phase !== "done") return { status: 409, reason: "receipt_conflict" };
			return { status: 202, reason: reply.status };
		} catch {
			return pending("owner_unreachable");
		}
	}

	private delay(attempt: number) {
		return Math.min(60 * 60 * 1000, this.retryMs * 2 ** Math.min(attempt, 10));
	}

	async retryDue(requestRedelivery: (receipt: Readonly<Row>, signal: AbortSignal) => Promise<void>) {
		if (this.retrying) return [];
		this.retrying = true;
		try {
			return await this.requestDue(requestRedelivery);
		} finally {
			this.retrying = false;
		}
	}

	private async requestDue(requestRedelivery: (receipt: Readonly<Row>, signal: AbortSignal) => Promise<void>) {
		const now = this.now();
		const rows = this.db.prepare(`SELECT * FROM receipts WHERE phase IN ('pending','received','requested')
			AND next<=? ORDER BY next LIMIT 16`).all(now) as Row[];
		const requested: string[] = [];
		for (const row of rows) {
			if (this.deliveries.has(row.delivery)) continue;
			if (row.created <= now - this.retentionMs || row.attempts >= this.maxAttempts || row.requests >= this.maxAttempts) {
				this.db.prepare("UPDATE receipts SET phase='held',reason='retry_expired' WHERE delivery=? AND phase=?")
					.run(row.delivery, row.phase);
				continue;
			}
			const update = this.db.prepare(`UPDATE receipts SET phase='requested',requests=requests+1,next=?
				WHERE delivery=? AND phase=? AND next=? AND requests=?`)
				.run(now + this.delay(row.requests), row.delivery, row.phase, row.next, row.requests);
			if (!update.changes) continue;
			requested.push(row.delivery);
			try {
				await this.deadline(signal => requestRedelivery(row, signal));
			} catch {
				this.db.prepare("UPDATE receipts SET reason='redelivery_request_failed' WHERE delivery=? AND phase='requested' AND requests=?")
					.run(row.delivery, row.requests + 1);
			}
		}
		return requested;
	}
}
