import {
	lstat,
	readFile,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export class FileExportValidationError extends Error {
	constructor(message: string, readonly artifact?: string) {
		super(message);
	}
}

function replaceExact(source: string, changes: unknown): string {
	if (!Array.isArray(changes) || changes.length < 1 || changes.length > 32)
		throw Error("Expected a bounded list of exact replacements");
	const spans = changes
		.map((change) => {
			if (
				!change ||
				typeof change.before !== "string" ||
				!change.before ||
				typeof change.after !== "string" ||
				change.after.includes("\0")
			)
				throw Error("Invalid exact text replacement");
			const start = source.indexOf(change.before);
			if (start < 0 || source.indexOf(change.before, start + 1) >= 0)
				throw new FileExportValidationError("Replacement needs exactly one matching original text span");
			return {
				start,
				end: start + change.before.length,
				after: change.after as string,
			};
		})
		.sort((a, b) => a.start - b.start);
	let result = "",
		cursor = 0;
	for (const span of spans) {
		if (span.start < cursor)
			throw new FileExportValidationError("Overlapping original text replacements");
		result += source.slice(cursor, span.start) + span.after;
		cursor = span.end;
	}
	return result + source.slice(cursor);
}

export function parseRoleFiles(output: string, allowEmpty = false): unknown[] {
	if (Buffer.byteLength(output) > 65536)
		throw new Error("Developer output exceeds the role limit");
	const handoff = output.search(/\r?\n\r?\nHandoff notes:\r?\n/);
	const artifact: unknown = JSON.parse(
		handoff < 0 ? output : output.slice(0, handoff),
	);
	if (
		!artifact ||
		typeof artifact !== "object" ||
		!("files" in artifact) ||
		!Array.isArray(artifact.files) ||
		(!allowEmpty && artifact.files.length === 0) ||
		artifact.files.length > 32
	)
		throw new Error("Expected a files array in developer output");
	return artifact.files;
}

export async function planRoleFiles(
	checkout: string,
	allowedPaths: readonly string[],
	output: string,
	allowEmpty = false,
) {
	const root = await realpath(checkout);
	const edits = parseRoleFiles(output, true);
	for (const edit of edits) {
		const path = (edit as {path?: unknown} | null)?.path;
		if (typeof path !== "string" || !allowedPaths.includes(path))
			throw Error("Unapproved or malformed file edit");
	}
	if (!edits.length && !allowEmpty)
		throw new FileExportValidationError("Return a files array with at least one edit for this stage");
	const files: {
		path: string;
		content: string;
		target: string;
		mode: number;
		before: string | null;
	}[] = [];
	const targets = await Promise.all(edits.map(async edit => {
		const file = edit as { path: string; content?: unknown; replacements?: unknown };
		const parts = file.path.split("/");
		if (parts.some(part => !part || part.startsWith(".") || !/^[a-zA-Z0-9_+.-]+$/.test(part)))
			throw Error("Unsafe developer path");
		const target = join(root, file.path);
		if ((await realpath(dirname(target))) !== dirname(target))
			throw Error("Symlink in developer path");
		const status = await lstat(target).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
		if (status && (!status.isFile() || status.nlink !== 1))
			throw Error("Developer target is not a regular standalone file");
		return { file, target, status };
	}));
	for (const {file, target, status} of targets) {
		if ((typeof file.content === "string") === Array.isArray(file.replacements))
			throw Error("Unapproved or malformed file edit");
		if (files.some(existing => existing.path === file.path))
			throw new FileExportValidationError("Return at most one edit per approved path: " + file.path);
		if (file.replacements && (!status || status.size > 65536))
			throw new FileExportValidationError("Exact replacements require an existing bounded file: " + file.path);
		let content = file.content;
		if (file.replacements) {
			const source = await readFile(target, "utf8");
			try {
				content = replaceExact(source, file.replacements);
			} catch (error) {
				if (!(error instanceof FileExportValidationError)) throw error;
				throw new FileExportValidationError(file.path + ": " + error.message);
			}
		}
		if (
			typeof content !== "string" ||
			content.includes("\0") ||
			Buffer.byteLength(content) > 65536
		)
			throw Error("Unsafe or oversized resulting file");
		files.push({
			path: file.path,
			content,
			target,
			before: status ? await readFile(target, "utf8") : null,
			mode: status ? status.mode & 0o777 : 0o644,
		});
	}
	return files;
}

export async function finishRoleFiles(
	files: Awaited<ReturnType<typeof planRoleFiles>>,
) {
	for (const file of files) {
		if ((await realpath(dirname(file.target))) !== dirname(file.target))
			throw Error("Unsafe recovered edit path");
		const info = await lstat(file.target).catch((e: NodeJS.ErrnoException) => {
			if (e.code !== "ENOENT") throw e;
		});
		if (
			info &&
			(!info.isFile() || info.nlink !== 1 || (info.mode & 0o777) !== file.mode)
		)
			throw Error("Recovered file type or permissions changed");
		const current = info ? await readFile(file.target, "utf8") : null;
		if (current === file.content) continue;
		if (current !== file.before)
			throw Error(
				"Worktree differs from both expected versions of " + file.path,
			);
		const temp = join(dirname(file.target), ".jam-edit-" + randomUUID());
		try {
			await writeFile(temp, file.content, { flag: "wx", mode: file.mode });
			await rename(temp, file.target);
		} finally {
			await rm(temp, { force: true });
		}
	}
	return files.map((f) => f.path);
}

export async function applyRoleFiles(
	checkout: string,
	allowedPaths: readonly string[],
	output: string,
) {
	return finishRoleFiles(await planRoleFiles(checkout, allowedPaths, output));
}
