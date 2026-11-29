import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { descriptions, schemas } from "./workspace-tool-contract.js";
import { permitted, WorkspaceReader, type WorkspaceManifest } from "./workspace-reader.js";
import { structuredDigest } from "./structured-ledger.js";

type Root = keyof WorkspaceManifest["roots"];
export type StructuredWorkspaceTool = keyof typeof schemas;
const prefix = "mcp__jam_workspace__";

function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === "object")
		return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
			.map(([key, child]) => [key, canonical(child)]));
	return value;
}

type Call = {
	tool: StructuredWorkspaceTool;
	arguments: string;
	taken: boolean;
  child?: string;
	digest?: string;
};

export const structuredToolNames = Object.keys(descriptions).map(tool => prefix + tool);

export async function projectStructuredWorkspace(
	directory: string, manifest: WorkspaceManifest, issues: number | readonly number[],
	files: {[R in Root]: readonly string[]}, baseline: Readonly<Record<string,string>> = {},
	absent: readonly string[] = [], writable: readonly string[] = [],
) {
	const selectedIssues: readonly number[] = typeof issues === "number" ? [issues] : issues;
	if (!selectedIssues.length || selectedIssues.some(issue => !Number.isSafeInteger(issue) || issue < 1) || !manifest.identity.revision || !manifest.identity.specifications)
		throw Error("Invalid structured workspace identity");
	const projection = await mkdtemp(join(directory, "projection-"));
	let selectedIndex = "";
	const content: [Root, string, string][] = [];
	const roots = { repository: join(projection, "repository"), specifications: join(projection, "specifications") };
	for (const root of ["repository", "specifications"] as const) {
		await mkdir(roots[root], { mode: 0o700 });
		const base = await realpath(manifest.roots[root]);
		for (const path of [...new Set(files[root])].sort()) {
			if (isAbsolute(path) || !permitted(path) || path.includes("\\") ||
				path.split("/").some(part => !part || part === "." || part === ".."))
				throw Error("Invalid structured workspace path");
			const source = join(base, path);
			const info = await lstat(source).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
			});
			if (!info) {
				if (root === "specifications" && path === "index.json") throw Error("Original pinned specification index is missing");
				if (root === "repository" && baseline[path]) throw Error("Original baseline read blob is missing");
				if (root === "repository" && writable.includes(path))
					await mkdir(dirname(join(roots[root], path)), { recursive: true, mode: 0o700 });
				continue;
			}
			if (root === "repository" && absent.includes(path))
				throw Error("Original optional Test context no longer has verified absence");
			if (!info.isFile() || relative(base, await realpath(source)) !== path)
				throw Error("Structured workspace path is not an original file");
			const target = join(roots[root], path);
			await mkdir(dirname(target), { recursive: true, mode: 0o700 });
			if (root === "specifications" && path === "index.json") {
				const sourceIndex = await readFile(source);
				if (createHash("sha256").update(sourceIndex).digest("hex") !== manifest.identity.specifications)
					throw Error("Original pinned specification index digest changed");
				const index = JSON.parse(sourceIndex.toString("utf8")) as {
					repository: string;
					entries: { issue: number; specifications: {path: string}[] }[];
				};
				if (!/^[-\w.]+\/[-\w.]+$/.test(index.repository) || !Array.isArray(index.entries))
					throw Error("Invalid structured specification index");
				const entries = index.entries.filter(entry => selectedIssues.includes(entry.issue))
					.map(entry => ({ ...entry, specifications: entry.specifications.filter(spec => files.specifications.includes(spec.path)) }));
				selectedIndex = JSON.stringify({ repository: index.repository, entries }) + "\n";
				await writeFile(target, selectedIndex, { mode: 0o400, flag: "wx" });
							content.push([root,path,structuredDigest(selectedIndex)]);
			} else {
				if (info.size > 1048576) throw Error("Unsupported structured read blob size");
				const bytes = await readFile(source);
				if (root === "repository" && baseline[path]) {
					if (info.mode & 0o111 || bytes.includes(0)) throw Error("Original Test context is not regular non-executable text");
					new TextDecoder("utf-8", {fatal:true}).decode(bytes);
					const oid = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
					if (oid !== baseline[path]) throw Error("Original baseline read blob changed");
				}
				await writeFile(target,bytes,{mode:0o400,flag:"wx"});
				content.push([root,path,createHash("sha256").update(bytes).digest("hex")]);
			}
		}
	}
	return { version: 1, identity: {
		revision: manifest.identity.revision,
		specifications: structuredDigest(JSON.stringify([manifest.identity.specifications, selectedIndex])),
	}, roots, readable: content.map(([root,path])=>({root,path})),
		grantDigest: structuredDigest(JSON.stringify(content)) } as const;
}

export class StructuredWorkspaceTurn {
	private readonly calls = new Map<string, Call>();
	private readonly reader: WorkspaceReader;
	private closed = false;
	private rejected = false;
	private readonly coverage = new Map<string,{size:number;ranges:[number,number][]}>();

	constructor(readonly input: string, manifest: WorkspaceManifest, private readonly strictReads = false,
		private readonly approvedOutputs: readonly string[] = [],
		private readonly reviewSourceGroups: readonly (readonly string[])[] = []) {
		this.reader = new WorkspaceReader(manifest);
	}

	declare(id: string, fullTool: string, args: unknown, child?: string) {
		if (this.closed || !id || !fullTool.startsWith(prefix) || this.calls.has(id))
			throw Error("Unknown structured tool call");
		const tool = fullTool.slice(prefix.length) as StructuredWorkspaceTool;
		if (!Object.hasOwn(schemas, tool)) throw Error("Unknown structured tool");
		if (child) {
      const read = schemas.workspace_read.parse(args);
      if (tool !== "workspace_read" || read.root !== "repository" || !this.approvedOutputs.includes(read.path) ||
          !Number.isSafeInteger(read.limit) || read.limit! < 1 || read.limit! > 8192)
        throw Error("Helper read is outside the approved bounded source");
    }
    this.calls.set(id, { tool, arguments: JSON.stringify(canonical(args)), taken: false, ...(child ? {child} : {}) });
	}

	async invoke(id: unknown, name: string, args: unknown, signal: AbortSignal) {
		try {
			const until = performance.now() + 1200;
			while (!this.closed && typeof id === "string" && !this.calls.has(id) && performance.now() < until)
				await delay(10, undefined, { signal });
			const call = typeof id === "string" ? this.calls.get(id) : undefined;
			if (this.closed || !call || call.taken || call.tool !== name ||
				call.arguments !== JSON.stringify(canonical(args))) throw Error("Structured workspace call lacks original authority");
			call.taken = true;
			let result;
			if (call.tool === "workspace_search") {
				const x = schemas.workspace_search.parse(args);
				result = await this.reader.search(x.root,x.query,x.path,x.offset,x.limit,x.lineOffset).catch(error=>{
					if ((error as NodeJS.ErrnoException).code!=="ENOENT" || x.root!=="repository" ||
						!this.approvedOutputs.includes(x.path)) throw error;
					return {identity:this.reader.manifest.identity,path:x.path,exists:false,matches:[],
						next:null,nextLine:0,scanned:0,skippedLarge:0};
				});
			} else {
				const x = schemas[call.tool].parse(args);
				if (call.tool === "workspace_list")
					result = await this.reader.list(x.root, x.path, x.offset, x.limit);
				else {
					result = await this.reader.read(x.root, x.path, x.offset, x.limit).catch(error => {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT" || x.root !== "repository" ||
							!this.approvedOutputs.includes(x.path)) throw error;
						return { identity: this.reader.manifest.identity, path: x.path, exists: false, bytes: 0, next: null };
					});
					if (!call.child && "size" in result && result.bytes>0) {
						const key=x.root+":"+x.path;
						const found=this.coverage.get(key)??{size:result.size,ranges:[]};
						if (found.size!==result.size) throw Error("Scoped workspace file changed size");
						found.ranges.push([result.offset,result.offset+result.bytes]);
						this.coverage.set(key,found);
					}
				}
			}
			call.digest = structuredDigest(JSON.stringify(result));
			return result;
		} catch (error) {
			this.rejected = true;
			throw error;
		}
	}

	private complete(root:Root,path:string) {
		const found=this.coverage.get(root+":"+path);
		if (!found) return false;
		let covered=0;
		for (const [start,end] of [...found.ranges].sort((left,right)=>left[0]-right[0])) {
			if (start>covered) return false;
			covered=Math.max(covered,end);
		}
		return covered===found.size;
	}

	evidence() {
		const source = this.reviewSourceGroups.length
			? this.reviewSourceGroups.every(group=>group.some(path=>this.complete("repository",path)))
			: [...this.coverage.keys()].some(key=>key.startsWith("repository:") &&
				/\.(?:[cm]?[jt]sx?|html?|css)$/i.test(key) && this.complete("repository",key.slice(11)));
		return {advertised:true,memberCalls:[...this.calls.values()].filter(call=>!call.child).length,sourceRead:source,
			specificationIndexRead:this.complete("specifications","index.json")};
	}

	assertComplete() {
		const evidence=this.evidence();
		if (this.rejected || [...this.calls.values()].some(call => !call.digest) ||
			(this.strictReads && (!evidence.sourceRead || !evidence.specificationIndexRead)))
			throw Error("Structured workspace did not finish its original allowed calls");
	}

	seal() {
		this.closed = true;
		this.assertComplete();
		return structuredDigest(JSON.stringify([
			this.input, this.reader.manifest.identity, [...this.calls.entries()],
		]));
	}
}
