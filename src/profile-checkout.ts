import { atomicJson, claimJson, readJson } from "./storage.js";
import { brokerRequestId, orderJsonFields } from "./continuous-task.js";
import { continuousSeedRetry, recordContinuousTaskRequest } from "./continuous-task-ledger.js";
import type { VsemuBrowserLease } from "./vsemu-browser-binding.js";
import type { TaskApproval } from "./task-approval.js";
import { constants } from "node:fs";
import { execFile } from "node:child_process";
import {
	mkdir,
	open,
	readFile,
	writeFile,
	rename,
	rm,
	stat,
	mkdtemp,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
export async function trackedFiles(cwd: string) {
	return (
		await run("git", ["-c", "core.hooksPath=/dev/null", "ls-files", "-z"], {
			cwd,
			timeout: 30000,
			maxBuffer: 32 * 1024 * 1024,
		})
	).stdout
		.split("\0")
		.filter(Boolean);
}
export async function git(cwd: string, ...args: string[]) {
	return (
		await run(
			"git",
			[
				"-c",
				"core.hooksPath=/dev/null",
				"-c",
				"user.name=JAM-Bot",
				"-c",
				"user.email=jam-bot@localhost",
				...args,
			],
			{ cwd, timeout: 30000, maxBuffer: 2 ** 20 },
		)
	).stdout.trimEnd();
}

export type ReviewPhase = "architecture" | "implementation" | "diagnosis";
export interface ConsultationProgress {
	phase: ReviewPhase;
	updatedAt: string;
	providers: {
		name: string;
		provider: string;
		model?: string;
		reason?: string;
		status: string;
		startedAt: string;
		updatedAt: string;
		finishedAt?: string;
	}[];
}
export interface Advice {
	name: string;
	provider: string;
	model?: string;
	effort?: string;
	startedAt?: string;
	finishedAt?: string;
	status: "ok" | "unavailable" | "error";
	text: string;
}
interface Request {
	workspace?: { index: string; documents: Record<string, string> };
	repoId?: number;
	issue?: number;
	includeDevelopmentPredecessor?: true;
	scope?: string;
	action:
		| "project-profile"
		| "publication-status"
		| "activate-vsemu-dev"
		| "verify-vsemu-dev"
		| "candidate-browser"
		| "seed"
		| "test-red"
		| "test-head"
		| "test"
		| "publish"
		| "consult";
	phase?: ReviewPhase;
	packet?: string;
	only?: string[];
	repo: string;
	sha?: string;
	base?: string;
	expected?: string;
	seedRecovery?: string;
	artifact?: {digest: string; tree: string};
	cards?: { issue: number; approval: TaskApproval; recipeIdentity?: string }[];
}
export interface WorkspaceInspection {
	revision: string;
	specifications: string;
	readers: {
		reader: string;
		adviser: { name: string; provider: string; model?: string };
		identity: { revision: string; specifications: string };
		observed: number;
		events: { operation: string; root: string; path: string; bytes: number }[];
	}[];
}
export function workspaceInspectionEvent(event: Record<string, unknown>) {
	const { operation, root, path, bytes } = event;
	if (
		typeof operation !== "string" ||
		![
			"read",
			"search",
			"search-scan",
			"list",
			"tools-list",
			"rejected-call",
		].includes(operation) ||
		(root !== "repository" && root !== "specifications") ||
		typeof path !== "string" ||
		path.length > 1024 ||
		path.startsWith("/") ||
		path.split("/").includes("..") ||
		typeof bytes !== "number" ||
		!Number.isSafeInteger(bytes) ||
		bytes < 0
	)
		throw Error("Invalid workspace inspection event");
	if (
		(operation === "tools-list" || operation === "rejected-call") &&
		(root !== "repository" || path !== "" || bytes !== 0)
	)
		throw Error("Invalid workspace inspection control event");
	return { operation, root, path, bytes };
}
export function requireWorkspaceInspection(
	inspection: WorkspaceInspection | undefined,
	revision: string,
	specifications: string,
	advice: Advice[],
) {
	if (
		!inspection ||
		inspection.revision !== revision ||
		inspection.specifications !== specifications ||
		!Array.isArray(inspection.readers) ||
		inspection.readers.length > 24
	)
		throw Error("Missing pinned workspace inspection evidence");
	for (const reader of inspection.readers) {
		if (
			reader.identity?.revision !== revision ||
			reader.identity?.specifications !== specifications ||
			!Array.isArray(reader.events) ||
			!advice.some(
				(a) =>
					a.name === reader.adviser?.name &&
					a.provider === reader.adviser?.provider &&
					a.model === reader.adviser?.model,
			)
		)
			throw Error(
				"Workspace inspection belongs to another adviser or snapshot",
			);
	}
	for (const adviser of advice.filter((a) => a.status === "ok")) {
		const verified = inspection.readers.some(
			(reader) =>
				reader.adviser.name === adviser.name &&
				reader.adviser.provider === adviser.provider &&
				reader.adviser.model === adviser.model &&
				reader.events.some(
					(event) =>
						event.operation === "read" &&
						event.root === "repository" &&
						event.bytes > 0 &&
						/\.(?:[cm]?[jt]sx?|html?|css)$/i.test(event.path),
				) &&
				reader.events.some(
					(event) =>
						event.operation === "read" &&
						event.root === "specifications" &&
						event.path === "index.json" &&
						event.bytes > 0,
				),
		);
		if (!verified)
			throw Error(
				"Adviser returned success without pinned code and specification reads",
			);
	}
}
export interface BrokerResult {
	bundle?: {sha256: string; size: number};
	sha: string;
	markdown?: string;
	owner?: string;
	developmentRecipe?: unknown;
	developmentRecipePredecessor?: unknown;
	advice?: Advice[];
	inspection?: WorkspaceInspection;
	dev?: string;
	artifact?: {digest: string; tree: string};
	candidateBrowser?: VsemuBrowserLease;
	devActivation?: {
		sha: string;
		digest: string;
		alreadyActive?: true;
		previous?: string | null;
		proof?: {
			version: 1; batch: string; generation: number; capability: string;
			sha: string; artifact: { digest: string; tree: string }; target: string;
			evidence: {
				catalog: { version: 1; revision: string; tree: string; artifact: string; check: string };
				served: string;
			};
		};
	};
	tests?: string[];
	log?: string;
	alreadyPublished?: boolean;
	awaitDeployment?: boolean;
}
export class PublisherSeedUnavailable extends Error {}
export class ProfileLookupUnavailable extends Error {}
export class ConsultationDeadline extends Error {}

interface Reply {
	consultationExpired?: true;
	uncertain?: boolean;
	ok: boolean;
	error?: string;
	value?: BrokerResult;
}
export interface ConsultationSubmission {
	id: string;
	digest: string;
	submittedAt: number;
}
export async function consultationReady(
	state: string,
	submission: ConsultationSubmission,
) {
	if (
		!/^[a-f0-9-]{36}$/.test(submission.id) ||
		!/^[a-f0-9]{64}$/.test(submission.digest) ||
		!Number.isSafeInteger(submission.submittedAt)
	)
		throw Error("Invalid saved consultation request");
	const root =
		process.env.JAM_PROFILE_EXCHANGE ?? "/var/lib/jam-profile-exchange";
	return (
		(await present(join(root, submission.id, "answer.json"))) ||
		(await present(
			join(state, "broker-requests", submission.digest, "reply.json"),
		)) ||
		Date.now() >= submission.submittedAt + 90_000
	);
}
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
const present = async (path: string) =>
	stat(path).then(
		() => true,
		(e) => {
			if (!missing(e)) throw e;
			return false;
		},
	);


async function promote(source: string, destination: string) {
	try {
		await rename(source, destination);
	} catch (e) {
		if (
			!["EEXIST", "ENOTEMPTY"].includes(
				(e as NodeJS.ErrnoException).code ?? "",
			) ||
			!(await present(destination))
		)
			throw e;
	}
}

export const brokerReplyFingerprint = (reply: unknown) =>
	createHash("sha256").update(JSON.stringify(reply, orderJsonFields)).digest("hex");

async function copyVerifiedSeedBundle(path: string, destination: string, proof: NonNullable<BrokerResult["bundle"]>) {
	if (!Number.isSafeInteger(proof.size) || proof.size<1 || proof.size>128*1024*1024 ||
		!/^[a-f0-9]{64}$/.test(proof.sha256)) throw Error("Invalid publisher seed bundle proof");
	const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
	try {
		const before=await fd.stat({bigint:true});
		if (!before.isFile() || before.nlink!==1n || before.uid!==0n || (before.mode & 0o022n) ||
			before.size!==BigInt(proof.size)) throw Error("Unsafe publisher seed bundle");
		let size=0;
		const hash=createHash("sha256");
		const copy=await open(destination,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
		try {
			for await (const chunk of fd.createReadStream({autoClose:false,highWaterMark:64*1024})) {
				size+=chunk.length;
				if (size>proof.size) throw Error("Publisher seed bundle changed");
				hash.update(chunk);
				await copy.writeFile(chunk);
			}
			const after=await fd.stat({bigint:true});
			if (size!==proof.size || after.ctimeNs!==before.ctimeNs || hash.digest("hex")!==proof.sha256 ||
				(await copy.stat()).size!==size)
				throw Error("Publisher seed bundle differs from its verified proof");
			await copy.sync();
		} finally {await copy.close();}
	} finally {await fd.close();}
}

export class CombinedValidationFailure extends Error {
	constructor(
		message: string,
		readonly request: string,
		readonly reply: string,
	) {
		super(message);
	}
}

export async function exchange(
	repository: string,
	request: Request,
	signal: AbortSignal,
	onSlow?: (progress: ConsultationProgress) => Promise<void>,
	onProgress?: (progress: ConsultationProgress) => Promise<void>,
	onSubmitted?: (submission: ConsultationSubmission, ready: boolean) => void,
) {
	signal.throwIfAborted();
	const root =
		process.env.JAM_PROFILE_EXCHANGE ?? "/var/lib/jam-profile-exchange";
	// Unscoped seeds deliberately read current remote state during integration reconciliation.
	const durable =
		!["project-profile", "publication-status", "activate-vsemu-dev", "verify-vsemu-dev"].includes(request.action) &&
		(request.action !== "seed" || Boolean(request.scope));
	const digest = createHash("sha256")
		.update(JSON.stringify(request, orderJsonFields))
		.digest("hex");
	const id = durable ? brokerRequestId(digest) : randomUUID();
	const dir = join(root, id),
		stage = join(root, ".prepared-" + id);
	const ledger = join(dirname(repository), "broker-requests", digest);
	const receipt = join(ledger, "reply.json"),
		intent = join(ledger, "submitted.json"),
		deadlineRecord = join(ledger, "deadline.json");
	const deadlineDisposition = async (until: number, timedOut: boolean) => {
		const claim = { id, digest, until, timedOut };
		if (await claimJson(deadlineRecord, claim)) return timedOut;
		const saved = await readJson<typeof claim>(deadlineRecord);
		if (saved.id !== id || saved.digest !== digest || saved.until !== until)
			throw Error("Consultation deadline differs from the original request");
		return saved.timedOut !== false;
	};
	if (
		onSubmitted &&
		(request.action !== "consult" ||
			request.phase !== "implementation" ||
			!request.sha ||
			request.only)
	)
		throw Error(
			"Only initial verified implementation advice can yield the native lane",
		);
	const submission = async () => {
		const saved = await readJson<ConsultationSubmission>(intent);
		if (saved.id !== id || saved.digest !== digest)
			throw Error("Saved consultation differs from the exact request");
		const submittedAt = saved.submittedAt ?? Math.trunc((await stat(intent)).mtimeMs);
		if (!Number.isSafeInteger(submittedAt) || submittedAt <= 0)
			throw Error("Invalid original consultation time");
		return { id, digest, submittedAt };
	};
	const value = (reply: Reply) => {
		if (reply.consultationExpired)
			throw new ConsultationDeadline("Original consultation deadline elapsed; late advice retained");
		if (
			!reply.ok &&
			request.action === "seed" &&
			reply.error === "Repository outside publisher scope"
		)
			throw new PublisherSeedUnavailable(
				"Publisher is not configured for this repository",
			);
		if (request.action === "test" && !reply.ok && reply.error?.startsWith("Validation failed for "))
			throw new CombinedValidationFailure("Profile broker: " + reply.error, digest,
				brokerReplyFingerprint(reply));
		if (!reply.ok) throw Error("Profile broker: " + reply.error);
		if (!reply.value) throw Error("Missing profile broker reply");
		if (request.action === "consult" && request.workspace)
			requireWorkspaceInspection(
				reply.value.inspection,
				request.sha!,
				createHash("sha256").update(request.workspace.index).digest("hex"),
				reply.value.advice ?? [],
			);
		return reply.value;
	};
	const cached = async () =>
		durable
			? readJson<Reply>(receipt).catch((e) => {
					if (!missing(e)) throw e;
					return undefined;
				})
			: undefined;
	const previous = await cached();
	if (previous) {
		if (onSubmitted) onSubmitted(await submission(), true);
		return value(previous);
	}
	recordContinuousTaskRequest(join(dirname(repository), "intake.sqlite"), request);
	if (!(await present(dir))) {
		if (!(await present(stage))) {
			if (durable && (await present(intent))) {
				const done = await cached();
				if (done) return value(done);
				throw Error(
					"Missing submitted profile broker request " +
						id +
						" requires reconciliation",
				);
			}
			const temp = await mkdtemp(join(root, ".preparing-"));
			try {
				if (request.sha && !["activate-vsemu-dev","verify-vsemu-dev"].includes(request.action)) {
					const tmp = join(temp, "export");
					await git(temp, "init", "--bare", "export");
					await git(tmp, "fetch", "--no-tags", repository, request.sha);
					await git(tmp, "update-ref", "refs/heads/export", request.sha);
					await git(
						tmp,
						"bundle",
						"create",
						join(temp, "candidate.bundle"),
						"refs/heads/export",
					);
					await rm(tmp, { recursive: true });
				}
				await writeFile(
					join(temp, "request.ready"),
					JSON.stringify({ ...request, brokerRequestId: id }),
					{ mode: 0o600 },
				);
				await promote(temp, stage);
			} finally {
				await rm(temp, { recursive: true, force: true });
			}
		}
		if (durable && !(await present(intent)))
			await claimJson(intent, {
				id,
				digest,
				action: request.action,
				submittedAt: Date.now(),
			});
		try {
			await promote(stage, dir);
		} catch (e) {
			if (!missing(e) || !(await present(dir))) throw e;
		}
	}
	const consult = request.action === "consult";
	const observed = consult ? await submission() : undefined;
	const answer = join(dir, "answer.json");
	if (observed) onSubmitted?.(observed, await present(answer));
	let received = false,
		retrySeed = false;
	try {
		const started = observed?.submittedAt ?? Date.now();
		let lastCheck = 0,
			observedSlow = false,
			progressKey = "";
		const until =
			started + (request.action === "consult" ? 35 * 60_000 : 240_000);
		let malformedReads = 0;
		while (consult || Date.now() < until) {
			signal.throwIfAborted();
			const reply = await readFile(answer, "utf8").catch(
				(e: NodeJS.ErrnoException) => {
					if (e.code !== "ENOENT") throw e;
					return "";
				},
			);
			if (consult && !reply && Date.now() >= until) {
				const done = await cached();
				if (done) return value(done);
				if (await deadlineDisposition(until, true))
					throw new ConsultationDeadline("Original consultation deadline elapsed; reconcile original request");
				await delay(100, undefined, { signal });
				continue;
			}
			const slow =
				Boolean(onSlow) &&
				!observedSlow &&
				Date.now() - started >= 90000 &&
				Date.now() - lastCheck >= 10000;
			if (!reply && (onProgress || slow)) {
				const current = await readJson<ConsultationProgress>(
					join(dir, "progress.json"),
				).catch((e) => {
					if (!missing(e) && !(e instanceof SyntaxError)) throw e;
				});
				if (
					current &&
					current.phase === request.phase &&
					Array.isArray(current.providers)
				) {
					const key = JSON.stringify(
						current.providers.map((p) => [p.name, p.model, p.status, p.reason]),
					);
					if (onProgress && key !== progressKey) {
						await onProgress(current);
						progressKey = key;
					}
					if (
						slow &&
						!reply &&
						current.providers.some((p) => p.status === "running")
					) {
						lastCheck = Date.now();
						observedSlow = true;
						await onSlow!(current);
					}
				}
			}
			if (!reply) {
				const done = await cached();
				if (done) return value(done);
				await delay(500, undefined, { signal });
				continue;
			}
			let result: Reply;
			try {
				result = JSON.parse(reply) as Reply;
			} catch (error) {
				if (!(error instanceof SyntaxError) || ++malformedReads > 10)
					throw error;
				await delay(500, undefined, { signal });
				continue;
			}
			const answerTime = consult ? await stat(answer).catch(async (error) => {
				if (missing(error) && await cached()) return undefined;
				throw error;
			}) : undefined;
			if (consult && !answerTime) return value((await cached())!);
			if (result.uncertain)
				throw Error(
					"Profile broker request " +
						id +
						" requires reconciliation: " +
						(result.error ?? "unknown external result"),
				);
			if (request.action === "consult" && request.workspace && result.value) {
				const file = join(dir, "workspace-reads.jsonl"),
					info = await stat(file);
				if (!info.isFile() || info.size > 2 * 1024 * 1024)
					throw Error("Invalid workspace inspection evidence");
				const raw = await readFile(file, "utf8");
				const expected = {
					revision: request.sha!,
					specifications: createHash("sha256")
						.update(request.workspace.index)
						.digest("hex"),
				};
				const readers = raw
					.split("\n")
					.filter(Boolean)
					.map((line) => {
						const row = JSON.parse(line);
						if (
							!/^(codex|antigravity)-[a-f0-9-]{36}$/.test(row.reader) ||
							!Array.isArray(row.events) ||
							row.identity?.revision !== expected.revision ||
							row.identity?.specifications !== expected.specifications ||
							!result.value?.advice?.some(
								(a) =>
									a.name === row.adviser?.name &&
									a.provider === row.adviser?.provider &&
									a.model === row.adviser?.model,
							)
						)
							throw Error("Invalid workspace reader identity");
						if (
							row.events.some(
								(event: {
									identity?: { revision: string; specifications: string };
								}) =>
									event.identity?.revision !== expected.revision ||
									event.identity?.specifications !== expected.specifications,
							)
						)
							throw Error("Workspace event belongs to another snapshot");
						const events = row.events
							.slice(0, 100)
							.map(workspaceInspectionEvent);
						return {
							reader: String(row.reader),
							adviser: {
								name: String(row.adviser.name),
								provider: String(row.adviser.provider),
								...(row.adviser.model
									? { model: String(row.adviser.model) }
									: {}),
							},
							identity: expected,
							observed: row.events.length,
							events,
						};
					});
				if (readers.length > 12) throw Error("Too many workspace readers");
				result.value.inspection = { ...expected, readers };
				requireWorkspaceInspection(
					result.value.inspection,
					expected.revision,
					expected.specifications,
					result.value.advice ?? [],
				);
				await mkdir(ledger, { recursive: true, mode: 0o700 });
				await writeFile(join(ledger, "workspace-reads.jsonl"), raw, {
					mode: 0o600,
				});
			}
			if (result.ok && request.action === "seed") {
				const bundle=join(dir,"seed.bundle");
				const value=result.value;
				if (request.seedRecovery && (value?.sha!==request.expected || value?.dev!==request.expected || !value?.bundle))
					throw Error("Recovered seed does not match its authorized main revision");
				const ref="refs/remotes/profile/seed";
				const fetch=(path: string) => git(repository,"fetch","--no-tags",path,"+refs/heads/seed:"+ref);
				if (value?.bundle) {
					const privateStage=await mkdtemp(join(repository,".verified-seed-"));
					try {
						const checked=join(privateStage,"seed.bundle");
						await copyVerifiedSeedBundle(bundle,checked,value.bundle);
						if (await git(repository,"bundle","list-heads",checked)!==value.sha+" refs/heads/seed")
							throw Error("Publisher seed bundle advertises a different revision");
						await fetch(checked);
						if (await git(repository,"rev-parse",ref)!==value.sha)
							throw Error("Fetched seed differs from the broker's verified revision");
					} finally {await rm(privateStage,{recursive:true,force:true});}
				} else await fetch(bundle);
				// A scoped checkout must remain reachable even if later fresh seeds move the shared ref.
				if (durable && result.value?.sha)
					await git(
						repository,
						"update-ref",
						"refs/jam-bot/seeds/" + digest,
						result.value.sha,
					);
			}
			if (answerTime && await deadlineDisposition(until, answerTime.mtimeMs >= until))
				result.consultationExpired = true;
			retrySeed =
				request.action === "seed" &&
				!result.ok &&
				result.error === "Repository outside publisher scope";
			if (durable && !retrySeed && !(await claimJson(receipt, result))) {
				const saved = await cached();
				if (!saved || brokerReplyFingerprint(saved) !== brokerReplyFingerprint(result))
					throw Error("Profile broker reply differs from the original receipt");
			}
			received = true;
			return value(result);
		}
		if (request.action === "project-profile")
			throw new ProfileLookupUnavailable(
				"The read-only profile lookup did not finish",
			);
		throw Error("Profile broker response requires reconciliation");
	} finally {
		if (received) {
			if (durable && retrySeed) await rm(intent, { force: true });
			await rm(dir, { recursive: true, force: true });
			await rm(stage, { recursive: true, force: true });
		}
	}
}

export async function checkout(
	state: string,
	repo: string,
	issue: number,
	signal: AbortSignal,
) {
	const store = join(state, "project.git");
	await mkdir(store, { recursive: true });
	await git(store, "init", "--bare");
	const path = join(state, "assignments", String(issue), "checkout.json");
	let seed = await readJson<BrokerResult>(path).catch(
		(e: NodeJS.ErrnoException) => {
			if (e.code !== "ENOENT") throw e;
		},
	);
	if (!seed) {
		seed = await exchange(
			store,
			{ action: "seed", repo, scope: "issue:" + issue,
				...continuousSeedRetry(join(state,"intake.sqlite"),repo,issue) },
			signal,
		);
		await atomicJson(path, seed);
	}
	const branch = "jam/issue-" + issue;
	const tree = join(state, "worktrees", String(issue));
	await mkdir(join(state, "worktrees"), { recursive: true });
	const existing = await git(store, "branch", "--list", branch);
	if (!existing)
		await git(store, "worktree", "add", "-b", branch, tree, seed.sha);
	else if (
		(await git(tree, "branch", "--show-current")) !== branch ||
		(await git(tree, "rev-parse", "HEAD")) !== seed.sha ||
		(await git(tree, "status", "--porcelain"))
	)
		throw Error("Existing worktree conflicts with the recorded task checkout");
	return { store, tree, branch, base: seed.sha, expected: seed.dev ?? "" };
}
