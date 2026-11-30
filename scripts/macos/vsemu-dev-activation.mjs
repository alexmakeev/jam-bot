import { cp, lstat, mkdir, mkdtemp, readlink, realpath, rename, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { confirmedVsemuArtifact, verifyVsemuArtifact } from "./vsemu-validation.mjs";

async function ownedDirectory(path) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) || await realpath(path) !== path)
    throw Error("Unsafe Vsemu Dev directory");
  return info;
}

async function existingPointer(directory) {
  const pointer = await readlink(join(directory,"current")).catch(error=>{
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (pointer && !/^releases\/[a-zA-Z0-9_-]+(?:\/dist)?$/.test(pointer))
    throw Error("Unexpected Vsemu Dev pointer");
  return pointer;
}

// Run under the dedicated publisher's ownership lock. The callback must verify the live ref and merged PR.
export async function activateVsemuDev({directory,artifactRoot,publication,readPublished}) {
  const {sha,artifact} = publication;
  if (!/^[a-f0-9]{40}$/.test(sha) || typeof readPublished !== "function")
    throw Error("Vsemu Dev activation requires a confirmed publication");
  await confirmedVsemuArtifact({vsemuArtifactRoot:artifactRoot},sha,artifact);
  const dev = await ownedDirectory(directory);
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
    await symlink(target,join(stage,"current"));
    if (previous) await symlink(previous,join(stage,"previous"));
    await checkPublished();
    if (previous) await rename(join(stage,"previous"),join(directory,"previous"));
    await rename(join(stage,"current"),join(directory,"current"));
    return {sha,digest:artifact.digest,previous};
  } finally {
    await rm(stage,{recursive:true,force:true});
  }
}
