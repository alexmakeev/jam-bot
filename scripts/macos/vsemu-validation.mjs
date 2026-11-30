import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { vsemuRecipe, vsemuTestPaths, vsemuTestPath } from "./runtime/vsemu-validation.js";

const run = promisify(execFile);
const revision = /^[a-f0-9]{40}$/;
const digest = value => createHash("sha256").update(value).digest("hex");
const fileLimit = 2000, totalLimit = 28 * 1024 * 1024, itemLimit = 8 * 1024 * 1024;
const checks = ["lesson-frame","wrong-answer","correct-answer","stage-one","reload-persistence"];
const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};
const releasePath = /^assets\/releases\/([0-9]{4}(?:-[0-9]{2}){2}_[0-9]{2}(?:-[0-9]{2}){2}-[a-f0-9]{20})\/(?:[a-zA-Z0-9_+.-]+\/)*[a-zA-Z0-9_+.-]+$/;
const source = module => fileURLToPath(new URL(module, import.meta.url));
const unitTests = source("./vsemu-unit-tests.mjs");
const sourceCheck = source("./vsemu-source-check.mjs");
const unitReporter = source("./unit-reporter.mjs");
const buildRunner = source("./vsemu-build-export.mjs");
const browserRunner = source("./vsemu-candidate-browser.mjs");
const policy = source("./runtime/vsemu-validation.js");
const lockDigest = "6e50803d8029ec96d32d6b7f808c3f12d1aed39295f34011a4bffb435c715a16";
const packageDigest = "e51e0d80f35811b6eb5c2a96cf999d5bbbaae3ed25ff09e87ebf1ae650d457ad";
const setup = `
set -eu
cp -R /code/. /workspace/
cd /workspace
test ! -e node_modules && test ! -L node_modules
ln -s /opt/vsemu/dependencies/node_modules node_modules
export PYTHONNOUSERSITE=1 PYTHONDONTWRITEBYTECODE=1
cmp package-lock.json /opt/vsemu/frontend-package-lock.json
python3 -I -B -c 'import sys; sys.path.insert(0,"/opt/vsemu/python"); from PIL import features; assert features.check("webp"), "Pillow WebP decoding unavailable"'
node /gate/vsemu-source-check.mjs
exec node "$@"
`;

export function vsemuArtifactFile(path, bytes) {
  const release = releasePath.exec(path);
  const contentType = types[extname(path)];
  if ((!release && path !== "index.html" && path !== "sw.js") || !contentType ||
      path.length > 240 || path.split("/").some(part => part === "." || part === ".." || part.startsWith(".")) ||
      !Buffer.isBuffer(bytes) || bytes.length > itemLimit)
    throw Error("Unsupported Vsemu artifact file");
  return {path, sha256: digest(bytes), bytes: bytes.length, contentType,
    cacheControl: release ? "public, max-age=31536000, immutable" : "no-cache"};
}

function summarizeArtifact(sha, tree, entries) {
  const files = entries.map(([path, bytes]) => vsemuArtifactFile(path, bytes))
    .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const paths = new Set(files.map(file => file.path));
  const releases = new Set(files.flatMap(({path}) => releasePath.exec(path)?.[1] ?? []));
  const [release] = releases;
  if (!revision.test(sha) || !revision.test(tree) || files.length > fileLimit || files.length !== paths.size ||
      files.reduce((bytes, file) => bytes + file.bytes, 0) > totalLimit ||
      releases.size !== 1 || !["index.html","sw.js","catalog.js","catalog.css"].every(name =>
        paths.has(name === "index.html" || name === "sw.js" ? name : "assets/releases/"+release+"/"+name)))
    throw Error("Invalid Vsemu artifact inventory");
  const manifest = {version: 1, revision: sha, tree, files};
  return {...manifest, digest: digest(JSON.stringify(manifest))};
}

export function parseVsemuArtifact(output, sha, tree) {
  const entries = output.trimEnd().split("\n").map(line => {
    const record = JSON.parse(line);
    if (!Array.isArray(record) || record.length !== 2 || !record.every(value => typeof value === "string"))
      throw Error("Invalid Vsemu artifact frame");
    const bytes = Buffer.from(record[1], "base64");
    if (bytes.toString("base64") !== record[1]) throw Error("Noncanonical Vsemu artifact bytes");
    return [record[0], bytes];
  });
  return {manifest: summarizeArtifact(sha, tree, entries), entries};
}

async function artifactFiles(directory, path = "", entries = [], bounds = {bytes: 0}, uid) {
  const absolute = join(directory, path);
  const info = await lstat(absolute);
  if (uid!==undefined && (info.uid!==uid || (info.mode & 0o022)))
    throw Error("Unsafe prior Vsemu Dev artifact owner");
  if (info.isDirectory()) {
    for (const name of await readdir(absolute))
      await artifactFiles(directory, path ? path + "/" + name : name, entries, bounds, uid);
  } else {
    if (!info.isFile() || info.nlink !== 1 || info.size > itemLimit ||
        entries.length >= fileLimit || (bounds.bytes += info.size) > totalLimit)
      throw Error("Unsafe cached Vsemu artifact");
    entries.push([path, await readFile(absolute)]);
  }
  return entries;
}

export async function collectVsemuDevAssets(directory, uid) {
  return (await artifactFiles(directory,"",[],{bytes:0},uid))
    .filter(([path]) => releasePath.test(path))
    .map(([path,bytes]) => vsemuArtifactFile(path,bytes));
}

export async function verifyVsemuArtifact(folder, sha, tree) {
  const pathname = join(folder, "manifest.json");
  const info = await lstat(pathname);
  if (!info.isFile() || info.nlink !== 1 || info.size > 512 * 1024)
    throw Error("Invalid Vsemu artifact manifest");
  const stored = JSON.parse(await readFile(pathname, "utf8"));
  const actual = summarizeArtifact(sha, tree, await artifactFiles(join(folder,"dist")));
  if (JSON.stringify(actual) !== JSON.stringify(stored)) throw Error("Vsemu artifact differs from its manifest");
  return actual;
}

const mount = (host, container) => ["--mount","type=bind,src="+host+",dst="+container+",readonly"];

function isolatedArgs(name) {
  const uid = process.platform === "linux" ? process.geteuid() || 1000 : 1000;
  const gid = process.platform === "linux" && process.geteuid() ? process.getegid() : 1000;
  return ["run","--rm","--pull","never","--name",name,"--label","jam-bot.validation="+name,
    "--network","none","--read-only","--cap-drop","ALL","--security-opt","no-new-privileges",
    "--user",uid+":"+gid,"--pids-limit","180","--memory","1024m","--cpus","2",
    "--tmpfs","/tmp:rw,nosuid,nodev,size=128m","--env","HOME=/tmp","--env","PLAYWRIGHT_BROWSERS_PATH=/ms-playwright",
    "--tmpfs","/workspace:rw,nosuid,nodev,size=128m,uid="+uid+",gid="+gid+",mode=700"];
}

function qualityLog(execution, tests) {
  return "Vsemu validation: " + JSON.stringify({version:vsemuRecipe, execution, tests,
    lock:lockDigest, package:packageDigest});
}

function gitBlob(bytes) {
  return createHash("sha1").update("blob "+bytes.length+"\0").update(bytes).digest("hex");
}

async function mountedFile(directory, path, bytes, mode, directories) {
  const filename=join(directory,path);
  const parent=dirname(filename);
  await mkdir(parent,{recursive:true,mode:0o700});
  await writeFile(filename,bytes,{mode:0o600,flag:"wx"});
  await chmod(filename,mode);
  for (let current=parent; current!==directory; current=dirname(current)) directories.add(current);
  return filename;
}

export async function stageVsemuSourceMount(tree, executionTree, paths) {
  if (!revision.test(executionTree)) throw Error("Invalid Vsemu validation tree");
  const parent=dirname(tree);
  const info=await lstat(parent);
  if (!info.isDirectory() || info.uid!==process.getuid?.() || (info.mode & 0o077) || await realpath(parent)!==parent)
    throw Error("Vsemu source handoff requires a private worktree parent");
  const {stdout}=await run("git",["-c","core.hooksPath=/dev/null","ls-tree","-r","-z",executionTree],
    {cwd:tree,maxBuffer:2*1024*1024,timeout:10000});
  const treePaths=stdout.split("\0").filter(Boolean);
  const expected=new Set(paths);
  if (treePaths.length!==expected.size || paths.length!==expected.size)
    throw Error("Vsemu source paths differ from the selected Git tree");
  const stage=await mkdtemp(join(parent,".vsemu-input-"));
  const directories=new Set([stage]);
  let total=0;
  try {
    for (const row of treePaths) {
      const entry=/^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/s.exec(row);
      if (!entry) throw Error("Unsupported file mode in Vsemu validation tree");
      const [,mode,blob,path]=entry;
      if (!expected.delete(path) || path.includes("\\") ||
          path.split("/").some(part=>!part || [".","..",".git"].includes(part.toLowerCase())))
        throw Error("Invalid tracked path in Vsemu validation tree");
      const source=join(tree,path);
      const sourceInfo=await lstat(source);
      if (!sourceInfo.isFile() || sourceInfo.nlink!==1 || sourceInfo.uid!==process.getuid?.() ||
          (sourceInfo.mode & 0o022) || await realpath(source)!==source ||
          (total+=sourceInfo.size)>128*1024*1024)
        throw Error("Unsafe tracked source in Vsemu validation tree");
      const bytes=await readFile(source);
      if (bytes.length!==sourceInfo.size || gitBlob(bytes)!==blob)
        throw Error("Vsemu source bytes differ from the selected Git tree");
      const mounted=await mountedFile(stage,path,bytes,mode==="100755"?0o755:0o644,directories);
      if (gitBlob(await readFile(mounted))!==blob)
        throw Error("Staged Vsemu source bytes differ from the selected Git tree");
    }
    for (const directory of directories) await chmod(directory,0o755);
    return stage;
  } catch (error) {
    await rm(stage,{recursive:true,force:true});
    throw error;
  }
}

async function publishArtifact(location, output, sha, tree, verifyBrowser) {
  const stage = await mkdtemp(join(location,".candidate-"));
  try {
    const {manifest, entries} = parseVsemuArtifact(output,sha,tree);
    const dist=join(stage,"dist");
    const directories=new Set([dist]);
    for (const [path,bytes] of entries) await mountedFile(dist,path,bytes,0o644,directories);
    for (const directory of directories) await chmod(directory,0o755);
    await mountedFile(stage,"manifest.json",JSON.stringify(manifest)+"\n",0o644,new Set());
    const browser = await verifyBrowser(stage,manifest);
    const destination = join(location,sha);
    try { await rename(stage,destination); }
    catch (error) {
      if (error.code !== "EEXIST" && error.code !== "ENOTEMPTY") throw error;
      const previous = await verifyVsemuArtifact(destination,sha,tree);
      if (previous.digest !== manifest.digest) throw Error("Competing Vsemu artifact for the same candidate");
    }
    return {manifest,browser};
  } finally {
    await rm(stage,{recursive:true,force:true});
  }
}

export async function testVsemuCandidate({project,tree,files,stage,sha,base,name,catalog=false}) {
  if (!revision.test(sha) || !revision.test(base) || !["test-red","test-head","test","publish"].includes(stage))
    throw Error("Invalid Vsemu validation inputs");
  const git = async (...args) => (await run("git",["-c","core.fsmonitor=false","-c","core.hooksPath=/dev/null",...args],
    {cwd:tree,maxBuffer:2**20})).stdout.trimEnd();
  await git("diff-files","--quiet","--");
  const executionTree = await git("write-tree");
  const execution = {stage, tree:executionTree, productionRevision:stage === "test-red" ? base : sha, testRevision:sha};
  if (!vsemuTestPaths.every(path=>files.includes(path))) throw Error("Missing a fixed Vsemu source check");
  const tests = stage === "test-red"
    ? (await git("diff","--name-only","--no-renames","-z",base,"--")).split("\0").filter(vsemuTestPath).sort()
    : [...vsemuTestPaths];
  if (!tests.length) throw Error("No changed Vsemu assertion test to validate against baseline");
  const safeName = /^jam-check-[a-f0-9-]{36}$/.test(name);
  if (!safeName || !/^sha256:[a-f0-9]{64}$/.test(project.image)) throw Error("Invalid pinned Vsemu runner");
  const inputs = ["package.json","package-lock.json"];
  const actual = await Promise.all(inputs.map(path=>readFile(join(tree,path)).then(digest)));
  if (actual[0] !== packageDigest || actual[1] !== lockDigest)
    throw Error("Vsemu package or lock differs from the pinned validation image");
  const quality = qualityLog(execution,tests);
  const sourcePaths = files.filter(path=>/^(?:src|scripts)\/[a-zA-Z0-9_-]+\.(?:m?js|py)$/.test(path));
  const mountedTree=await stageVsemuSourceMount(tree,executionTree,files);
  const code = [...isolatedArgs(name),"--env","JAM_VSEMU_SOURCES="+JSON.stringify(sourcePaths),
    ...mount(mountedTree,"/code"),...mount(sourceCheck,"/gate/vsemu-source-check.mjs"),
    ...mount(policy,"/gate/vsemu-validation.js"),...mount(unitTests,"/gate/vsemu-unit-tests.mjs"),
    ...mount(unitReporter,"/gate/unit-reporter.mjs"),...mount(buildRunner,"/gate/vsemu-build-export.mjs")];
  const command = (params,args=[]) => [...code,...args,"--entrypoint","sh",project.image,"-c",setup,"vsemu",...params];
  const invoke = (args,maxBuffer=1024*1024) => run("docker",args,{timeout:85000,maxBuffer});
  const verifyBrowser = (folder,manifest) => runVsemuBrowser(folder,manifest,project.image,name+"-browser",{catalog});

  try {
    let unit;
    try {
      const {stdout} = await invoke(command(["--test","--test-concurrency=1","--test-reporter=/gate/unit-reporter.mjs",
        "/gate/vsemu-unit-tests.mjs"],["--env","JAM_VSEMU_TESTS="+JSON.stringify(tests)]));
      unit = stdout.trimEnd();
      const receipts = unit.split("\n").filter(line=>line.startsWith("Unit results: "));
      const summary = receipts.length===1 && JSON.parse(receipts[0].slice("Unit results: ".length));
      if (!summary || summary.passed!==tests.length || summary.failed!==0 ||
          summary.skipped || summary.todo || summary.aggregates || summary.incomplete)
        throw Error("Vsemu gate did not complete every selected source check");
    } catch (error) {
      throw Error([quality,error.stdout?.trimEnd(),error.stderr?.slice(-4000),error.message?.slice(0,1000)].filter(Boolean).join("\n"));
    }
    let log = [quality,unit].join("\n");
    if (stage === "test-red") return {tests, log};
    if (stage === "test-head") return {tests, log};
    const location = project.vsemuArtifactRoot;
    const info = await lstat(location);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) || await realpath(location) !== location)
      throw Error("Unsafe trusted Vsemu artifact directory");
    const destination = join(location,sha);
    const existing = await lstat(destination).catch(error=>{if(error.code==="ENOENT")return;throw error;});
    let manifest, browser;
    if (existing) {
      if (!existing.isDirectory() || existing.uid !== process.getuid?.() || (existing.mode & 0o022))
        throw Error("Unsafe cached Vsemu candidate directory");
      manifest = await verifyVsemuArtifact(destination,sha,executionTree);
      browser = await verifyBrowser(destination,manifest);
    } else {
      if (stage === "publish") throw Error("Vsemu publication requires the already tested immutable artifact");
      const {stdout} = await invoke(command(["/gate/vsemu-build-export.mjs"]),40*1024*1024);
      ({manifest,browser} = await publishArtifact(location,stdout,sha,executionTree,verifyBrowser));
    }
    const {catalog:catalogProof,...browserProof}=browser;
    log += "\nVsemu browser: "+JSON.stringify(browserProof);
    if (catalogProof) log+="\nVsemu catalog: "+JSON.stringify(catalogProof);
    return {tests, log, artifact:{digest:manifest.digest, tree:executionTree}};
  } catch (error) {
    throw Error("Validation failed for "+vsemuRecipe+"\n"+String(error.message).slice(-9000));
  } finally {
    await run("docker",["rm","-f",name,name+"-browser"],{timeout:10000}).catch(()=>{});
    await rm(mountedTree,{recursive:true,force:true});
  }
}

export async function confirmedVsemuArtifact(project, sha, expected) {
  if (!expected || !revision.test(expected.tree) || !/^[a-f0-9]{64}$/.test(expected.digest))
    throw Error("Publication has no exact reviewed Vsemu artifact");
  const folder = join(project.vsemuArtifactRoot,sha);
  if (await realpath(folder) !== folder) throw Error("Unsafe confirmed Vsemu artifact directory");
  const actual = await verifyVsemuArtifact(folder,sha,expected.tree);
  if (actual.digest !== expected.digest) throw Error("Confirmed Vsemu artifact differs from its reviewed digest");
  return {tree:actual.tree,digest:actual.digest};
}

export async function runVsemuBrowser(folder, manifest, image, name, {marker,signal,catalog=false,servedSocket}={}) {
  if (!/^sha256:[a-f0-9]{64}$/.test(image) || !/^(?:jam-check-[a-f0-9-]{36}-browser|jam-vsemu-browser-[a-f0-9]{20})$/.test(name))
    throw Error("Invalid isolated Vsemu browser identity");
  const args=[...isolatedArgs(name),
    ...mount(join(folder,"dist"),"/artifact"),...mount(join(folder,"manifest.json"),"/gate/manifest.json"),
    ...mount(browserRunner,"/gate/vsemu-candidate-browser.mjs")];
  if (marker) args.push("--env","JAM_VSEMU_REVIEW_MARKER="+marker);
  if (servedSocket) args.push(...mount(servedSocket,"/run/jam-dev.sock"));
  const mode=servedSocket ? "--served-catalog" :
    marker ? (catalog ? "--snapshot-catalog" : "--snapshot") : catalog ? "--catalog" : undefined;
  const argv=[...args,"--entrypoint","node",image,"/gate/vsemu-candidate-browser.mjs",...(mode?[mode]:[])];
  try {
    const {stdout}=await run("docker",argv,{timeout:marker?35000:85000,maxBuffer:1024*1024,signal});
    const evidence=JSON.parse(stdout);
    if (evidence.revision!==manifest.revision || evidence.artifact!==manifest.digest ||
        (marker ? evidence.marker!==marker || typeof evidence.view!=="string" || evidence.view.length>12000
          : JSON.stringify(evidence.checks)!==JSON.stringify(checks)))
      throw Error("Vsemu Chromium evidence differs from the candidate");
    const expectedCatalog = catalog ? {
      version:1,revision:manifest.revision,tree:manifest.tree,artifact:manifest.digest,
      check:"home-family-draft-navigation",
    } : undefined;
    if (JSON.stringify(evidence.catalog)!==JSON.stringify(expectedCatalog))
      throw Error("Vsemu catalog evidence differs from the reviewed candidate");
    return evidence;
  } finally {
    await run("docker",["rm","-f",name],{timeout:10000}).catch(()=>{});
  }
}

export class VsemuDevProofFailure extends Error {}

export async function verifyVsemuServedFile(origin, path, expected) {
  const response = await fetch(new URL(path,origin), {redirect:"manual",signal:AbortSignal.timeout(5000)});
  if (!response.ok || !response.body || response.headers.get("content-type")!==expected.contentType ||
      response.headers.get("cache-control")!==expected.cacheControl)
    throw new VsemuDevProofFailure("Dev response differs from reviewed artifact: "+path);
  const reader=response.body.getReader();
  const chunks=[];
  let size=0;
  try {
    for (let part=await reader.read(); !part.done; part=await reader.read()) {
      size+=part.value.byteLength;
      if (size>expected.bytes) throw new VsemuDevProofFailure("Dev response is oversized: "+path);
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(()=>{}); }
  const bytes=Buffer.concat(chunks);
  if (size!==expected.bytes || digest(bytes)!==expected.sha256)
    throw new VsemuDevProofFailure("Dev response bytes differ from reviewed artifact: "+path);
  return bytes;
}

export async function proveVsemuServedDev(folder,manifest,image,name) {
  const origin="http://127.0.0.1:4183";
  const containerIdentity=async() => (await run("docker",["inspect","--format",
    '{{.Id}}|{{.State.Running}}|{{.State.StartedAt}}|{{range index .NetworkSettings.Ports "4183/tcp"}}{{.HostIp}}:{{.HostPort}}{{end}}',
    "vsemu-dev"],{timeout:5000})).stdout.trim();
  const container=await containerIdentity();
  if (!/^[a-f0-9]{64}\|true\|[^|]+\|127\.0\.0\.1:4183$/.test(container))
    throw new VsemuDevProofFailure("Dev container does not own the expected private endpoint");
  const filter=new Map(manifest.files.map(file=>["/"+file.path,file]));
  const checked=new Map();
  const temp=await mkdtemp(join(dirname(folder),".dev-proof-"));
  const socket=join(temp,"dev.sock");
  let failure;
  let requests=0;
  const read=async path=>{
    const file=filter.get(path==="/" ? "/index.html" : path);
    if (!file || ++requests>manifest.files.length*4)
      throw new VsemuDevProofFailure("Dev request outside reviewed artifact: "+path);
    const bytes=await verifyVsemuServedFile(origin,path,file);
    checked.set(path,file.sha256);
    return {file,bytes};
  };
  const relay=createServer(async (request,response)=>{
    if (!["GET","HEAD"].includes(request.method)) return response.writeHead(405).end();
    try {
      const {file,bytes}=await read(request.url);
      response.writeHead(200,{"Content-Type":file.contentType,"Cache-Control":file.cacheControl});
      response.end(request.method==="HEAD" ? undefined : bytes);
    } catch (error) {
      failure ??= error;
      response.writeHead(503).end();
    }
  });
  try {
    await read("/sw.js");
    await new Promise((resolve,reject)=>{
      relay.once("error",reject);
      relay.listen(socket,resolve);
    });
    await chmod(socket,0o666);
    const evidence=await runVsemuBrowser(folder,manifest,image,name,{catalog:true,servedSocket:socket}).catch(error=>{
      if (failure) throw failure;
      if (error.code!==undefined && error.code!==1) throw error;
      throw new VsemuDevProofFailure("Dev Chromium checks failed");
    });
    if (failure) throw failure;
    if (!checked.has("/") || ![...checked.keys()].some(path=>path.endsWith("/catalog.js")) ||
        await containerIdentity()!==container)
      throw new VsemuDevProofFailure("Dev endpoint changed or did not serve the reviewed application");
    await read("/");
    await read("/sw.js");
    return {catalog:evidence.catalog,served:digest(JSON.stringify([...checked].sort())),container};
  } finally {
    if (relay.listening) await new Promise(resolve=>relay.close(resolve));
    await rm(temp,{recursive:true,force:true});
  }
}
