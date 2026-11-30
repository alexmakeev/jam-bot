import { chmod, cp, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { collectVsemuDevAssets, confirmedVsemuArtifact, verifyVsemuArtifact, VsemuDevProofFailure } from "./vsemu-validation.mjs";
import { devAssetRelease, devReleasePath, retainedAssetsName } from "./vsemu-dev-server.mjs";

async function ownedDirectory(path,uid=process.getuid?.()) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o022) || await realpath(path) !== path)
    throw Error("Unsafe Vsemu Dev directory");
  return info;
}

async function publicDirectory(path) {
  const created = await mkdir(path,{mode:0o755}).then(()=>true,error=>{
    if (error.code!=="EEXIST") throw error;
    return false;
  });
  const info = await ownedDirectory(path);
  if (created) await chmod(path,0o755);
  return info;
}

async function existingPointer(directory) {
  const pointer = await readlink(join(directory,"current")).catch(error=>{
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (pointer && !devReleasePath.test(pointer))
    throw Error("Unexpected Vsemu Dev pointer");
  return pointer;
}

async function retainAssets(directory,target,files,{preflight=false,verifyOnly=false}={}) {
  const inventories = new Map();
  for (const {path,sha256} of files) {
    const release=devAssetRelease(path);
    if (!release) continue;
    const record=inventories.get(release) ?? {};
    record[path]=sha256;
    inventories.set(release,record);
  }
  if (!inventories.size) return;
  const retained = join(directory,retainedAssetsName);
  if (!verifyOnly) await publicDirectory(retained);
  else await ownedDirectory(retained);
  const current = await readdir(retained);
  const additions = [...inventories.keys()].filter(release=>!current.includes(release+".json"));
  if (current.length+additions.length>256) throw Error("Vsemu Dev retained release index limit exceeded");
  for (const [release,files] of inventories) {
    const name=join(retained,release+".json");
    const saved=await lstat(name).catch(error=>{if(error.code!=="ENOENT")throw error;});
    if (saved) {
      if (!saved.isFile() || saved.nlink!==1 || saved.size>512*1024 || (saved.mode & 0o022) ||
          saved.uid!==process.getuid?.()) throw Error("Unsafe retained Vsemu Dev manifest");
      const prior=JSON.parse(await readFile(name,"utf8"));
      if (prior.version!==1 || !devReleasePath.test(prior.target) ||
          JSON.stringify(Object.entries(prior.files).sort())!==JSON.stringify(Object.entries(files).sort()))
        throw Error("Conflicting Vsemu Dev release URL");
      continue;
    }
    if (verifyOnly) throw new VsemuDevProofFailure("Reviewed Dev release assets were not retained");
    if (preflight) continue;
    const staged = await mkdtemp(join(retained,".record-"));
    try {
      const record=join(staged,"manifest.json");
      await writeFile(record,JSON.stringify({version:1,target,files}),{mode:0o600,flag:"wx"});
      await chmod(record,0o644);
      await rename(record,name);
    } finally { await rm(staged,{recursive:true,force:true}); }
  }
}

// Match the advisory lock used by the original Dev updater. The startup wrapper inherits it.
export async function requireVsemuDevLock(directory) {
  const lock=join(directory,"update.lock");
  const info=await lstat(lock);
  if (!info.isFile() || info.nlink!==1 || info.uid!==process.getuid?.() || (info.mode & 0o022) ||
      await realpath(lock)!==lock)
    throw Error("Unsafe Vsemu Dev update lock");
  for (const fd of await readdir("/proc/self/fd")) {
    const target=await readlink("/proc/self/fd/"+fd).catch(()=>undefined);
    if (target===lock && /FLOCK\s+ADVISORY\s+WRITE/.test(await readFile("/proc/self/fdinfo/"+fd,"utf8")))
      return;
  }
  throw Error("Vsemu Dev publisher requires the installed exclusive update lock");
}

// Run under the dedicated publisher's ownership lock. The callback must verify the live ref and merged PR.
export async function activateVsemuDev({directory,artifactRoot,devOwnerUid=process.getuid?.(),publication,readPublished}) {
  const {sha,artifact} = publication;
  if (!/^[a-f0-9]{40}$/.test(sha) || typeof readPublished !== "function")
    throw Error("Vsemu Dev activation requires a confirmed publication");
  await confirmedVsemuArtifact({vsemuArtifactRoot:artifactRoot},sha,artifact);
  const dev = await ownedDirectory(directory,devOwnerUid);
  const releases = join(directory,"releases");
  if ((await publicDirectory(releases)).dev !== dev.dev)
    throw Error("Vsemu Dev releases must share the pointer filesystem");
  const name = "jam-"+sha+"-"+artifact.digest.slice(0,16);
  const destination = join(releases,name);
  const target = "releases/"+name+"/dist";
  const previous = await existingPointer(directory);
  const checkPublished = async () => {
    const live = await readPublished();
    if (live?.sha !== sha || live.artifact?.digest !== artifact.digest || live.artifact?.tree !== artifact.tree)
      throw Error("Vsemu Dev activation differs from the current verified publication");
  };
  await checkPublished();
  if (previous === target) {
    const installed = await verifyVsemuArtifact(destination,sha,artifact.tree);
    if (installed.digest !== artifact.digest) throw Error("Activated Dev artifact changed");
    await retainAssets(directory,target,installed.files);
    return {sha,digest:artifact.digest,alreadyActive:true};
  }
  const stage = await mkdtemp(join(directory,".activation-"));
  try {
    const staged = join(stage,"artifact");
    try {
      await lstat(destination);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await cp(join(artifactRoot,sha),staged,{recursive:true,errorOnExist:true,force:false});
      await ownedDirectory(staged);
      if ((await readdir(staged)).sort().join(",")!=="dist,manifest.json")
        throw Error("Unexpected files in the Vsemu Dev release envelope");
      const copied = await verifyVsemuArtifact(staged,sha,artifact.tree);
      if (copied.digest !== artifact.digest) throw Error("Copied Vsemu Dev candidate changed");
      await chmod(staged,0o711);
      await rename(staged,destination);
    }
    await ownedDirectory(destination);
    const installed = await verifyVsemuArtifact(destination,sha,artifact.tree);
    if (installed.digest !== artifact.digest || await existingPointer(directory) !== previous)
      throw Error("Vsemu Dev state changed before activation");
    if (previous) {
      const previousRoot=join(directory,previous);
      const previousOwner=previous.startsWith("releases/jam-") ? process.getuid?.() : devOwnerUid;
      await ownedDirectory(previousRoot,previousOwner);
      await retainAssets(directory,previous,await collectVsemuDevAssets(previousRoot,previousOwner));
    }
    await retainAssets(directory,target,installed.files,{preflight:true});
    await symlink(target,join(stage,"current"));
    if (previous) await symlink(previous,join(stage,"previous"));
    await checkPublished();
    if (previous) await rename(join(stage,"previous"),join(directory,"previous"));
    if (await existingPointer(directory)!==previous) throw Error("Vsemu Dev pointer changed before activation");
    await rename(join(stage,"current"),join(directory,"current"));
    await retainAssets(directory,target,installed.files);
    return {sha,digest:artifact.digest,previous};
  } finally {
    await rm(stage,{recursive:true,force:true});
  }
}

async function readDevRecord(file) {
  const info=await lstat(file).catch(error=>{if(error.code!=="ENOENT")throw error;});
  if (!info) return;
  if (!info.isFile() || info.uid!==process.getuid?.() || info.nlink!==1 || (info.mode & 0o077) || info.size>16384)
    throw new VsemuDevProofFailure("Unsafe Dev proof record");
  try { return JSON.parse(await readFile(file,"utf8")); }
  catch { throw new VsemuDevProofFailure("Uncertain saved Dev proof record"); }
}

async function syncRecord(file,record) {
  const bytes=JSON.stringify(record);
  if (!bytes || Buffer.byteLength(bytes)>16384) throw new VsemuDevProofFailure("Dev proof record exceeds its bound");
  const handle=await open(file,"wx",0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally { await handle.close(); }
  const folder=await open(join(file,".."),"r");
  try { await folder.sync(); } finally { await folder.close(); }
}

function requireServedEvidence(evidence,identity) {
  const catalog=evidence?.catalog;
  if (!evidence || Object.keys(evidence).sort().join(",")!=="catalog,container,served" ||
      !catalog || Object.keys(catalog).sort().join(",")!=="artifact,check,revision,tree,version" ||
      catalog.version!==1 || catalog.check!=="home-family-draft-navigation" || catalog.revision!==identity.sha ||
      catalog.tree!==identity.artifact.tree || catalog.artifact!==identity.artifact.digest ||
      !/^[a-f0-9]{64}$/.test(evidence.served) ||
      !/^[a-f0-9]{64}\|true\|[0-9T:.Z+-]{10,40}\|127\.0\.0\.1:4183$/.test(evidence.container))
    throw new VsemuDevProofFailure("Dev verification did not return exact bounded evidence");
  return evidence;
}

export async function activateAndProveVsemuDev({directory,artifactRoot,devOwnerUid,readPublished,publication,batch,
  generation,capability,prove,verifyOnly=false}) {
  const {sha,artifact}=publication;
  if (!/^[a-f0-9-]{36}$/.test(batch) || !Number.isSafeInteger(generation) || generation<1 ||
      !/^[a-f0-9]{64}$/.test(capability) || typeof prove!=="function")
    throw new VsemuDevProofFailure("Invalid Dev activation authorization");
  const location=join(artifactRoot,".dev-intent");
  if (!verifyOnly) await mkdir(location,{mode:0o700,recursive:true});
  await ownedDirectory(location).catch(()=>{
    throw new VsemuDevProofFailure("Missing or unsafe Dev proof custody");
  });
  const intentPath=join(location,batch+".json");
  const target="releases/jam-"+sha+"-"+artifact.digest.slice(0,16)+"/dist";
  const identity={version:1,batch,generation,capability,sha,artifact,target};
  const assertPublished=async()=>{
    const live=await readPublished();
    if (live.sha!==sha || live.artifact?.tree!==artifact.tree || live.artifact?.digest!==artifact.digest || live.batch!==batch)
      throw new VsemuDevProofFailure("The published Dev subject changed");
    return live;
  };
  await assertPublished();
  await confirmedVsemuArtifact({vsemuArtifactRoot:artifactRoot},sha,artifact);
  let intent=await readDevRecord(intentPath).catch(()=>{
    throw new VsemuDevProofFailure("Uncertain saved Dev activation intent");
  });
  if (!intent) {
    if (verifyOnly) throw new VsemuDevProofFailure("Missing original Dev activation intent");
    const previous=await existingPointer(directory);
    intent={identity,previous:previous ?? null};
    await syncRecord(intentPath,intent);
    if (previous!==target)
      await activateVsemuDev({directory,artifactRoot,devOwnerUid,publication,readPublished:assertPublished});
  }
  if (JSON.stringify(intent.identity)!==JSON.stringify(identity) || await existingPointer(directory)!==target ||
      (intent.previous!==null && !devReleasePath.test(intent.previous)))
    throw new VsemuDevProofFailure("Saved Dev activation requires the original pointer and authorization");
  if (intent.previous && intent.previous!==target) {
    const retained=await readlink(join(directory,"previous")).catch(()=>undefined);
    if (retained!==intent.previous)
      throw new VsemuDevProofFailure("Dev rollback target changed or was not retained");
    await ownedDirectory(join(directory,retained),retained.startsWith("releases/jam-") ? process.getuid?.() : devOwnerUid);
  }
  const installed=await verifyVsemuArtifact(join(directory,target,".."),sha,artifact.tree);
  if (installed.digest!==artifact.digest) throw new VsemuDevProofFailure("Activated Dev artifact changed");
  const outcomePath=join(location,batch+"-proof-outcome.json");
  const outcome=await readDevRecord(outcomePath);
  if (outcome) {
    if (JSON.stringify(outcome.identity)!==JSON.stringify(identity) || !outcome.evidence || outcome.failure)
      throw new VsemuDevProofFailure(outcome.failure ?? "Saved Dev proof differs from this release");
    await retainAssets(directory,target,installed.files,{verifyOnly:true});
    const evidence=requireServedEvidence(outcome.evidence,identity);
    return {sha,digest:artifact.digest,previous:intent.previous,proof:{...identity,evidence}};
  }
  if (verifyOnly) throw new VsemuDevProofFailure("Missing original Dev verification outcome");
  await retainAssets(directory,target,installed.files);
  const attemptFiles=[1,2].map(number=>join(location,batch+"-proof-"+number+".json"));
  const slot=(await Promise.all(attemptFiles.map(readDevRecord))).findIndex(record=>!record);
  if (slot<0) throw new VsemuDevProofFailure("Dev verification attempt limit reached");
  await syncRecord(attemptFiles[slot],{identity,attempt:slot+1});
  let evidence;
  try {
    evidence=requireServedEvidence(await prove(join(artifactRoot,sha),installed),identity);
    await assertPublished();
    if (await existingPointer(directory)!==target)
      throw new VsemuDevProofFailure("Dev pointer changed during verification");
  } catch (error) {
    if (error instanceof VsemuDevProofFailure) await syncRecord(outcomePath,{identity,failure:error.message.slice(0,512)});
    throw error;
  }
  await syncRecord(outcomePath,{identity,evidence});
  return {sha,digest:artifact.digest,previous:intent.previous,proof:{...identity,evidence}};
}
