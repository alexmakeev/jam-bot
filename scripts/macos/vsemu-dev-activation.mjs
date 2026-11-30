import { cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { collectVsemuDevAssets, confirmedVsemuArtifact, verifyVsemuArtifact } from "./vsemu-validation.mjs";
import { devAssetRelease, devReleasePath, retainedAssetsName } from "./vsemu-dev-server.mjs";

async function ownedDirectory(path,uid=process.getuid?.()) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o022) || await realpath(path) !== path)
    throw Error("Unsafe Vsemu Dev directory");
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

async function retainAssets(directory,target,files,{preflight=false}={}) {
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
  await mkdir(retained,{mode:0o755,recursive:true});
  await ownedDirectory(retained);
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
    if (preflight) continue;
    const staged = await mkdtemp(join(retained,".record-"));
    try {
      await writeFile(join(staged,"manifest.json"),JSON.stringify({version:1,target,files}),{mode:0o644,flag:"wx"});
      await rename(join(staged,"manifest.json"),name);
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
  await mkdir(releases,{mode:0o755,recursive:true});
  if ((await ownedDirectory(releases)).dev !== dev.dev)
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
      const copied = await verifyVsemuArtifact(staged,sha,artifact.tree);
      if (copied.digest !== artifact.digest) throw Error("Copied Vsemu Dev candidate changed");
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
