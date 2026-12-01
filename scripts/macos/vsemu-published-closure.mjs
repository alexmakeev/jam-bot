import { createHash } from "node:crypto";
import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { confirmIntegrationPublication } from "./integration-pr.mjs";
import { requireVsemuDevLock } from "./vsemu-dev-activation.mjs";
import { devReleasePath } from "./vsemu-dev-server.mjs";
import { confirmedVsemuArtifact, proveVsemuServedDev, verifyVsemuArtifact } from "./vsemu-validation.mjs";
import { openCiPublisher } from "../ci-onboarding/publisher-transport.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const sha = /^[a-f0-9]{40}$/;
const hash = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const repo = "alexmakeev/vsemu-ru";

async function protectedBytes(path) {
  const file = await lstat(path);
  const parent = await lstat(dirname(path));
  if (await realpath(path)!==path || !file.isFile() || file.nlink!==1 || file.uid!==0 ||
      (file.mode & 0o022) || !parent.isDirectory() || parent.uid!==0 || (parent.mode & 0o022) ||
      file.size>32768)
    throw Error("Unsafe Vsemu published closure custody");
  return readFile(path);
}

export async function verifyPublishedVsemuHost(source, configPath, exchange) {
  const [raw, configBytes] = await Promise.all([protectedBytes(source),protectedBytes(configPath)]);
  const subject = JSON.parse(raw);
  const config = JSON.parse(configBytes);
  const publisher = config.scopedPublisher;
  const project = config.projects?.[repo];
  const ref = publisher?.appCredential?.reference;
  const ledger = publisher?.continuous;
  if (process.getuid?.()!==0 || Object.keys(config.projects ?? {}).length!==1 ||
      publisher?.scope?.repo!==repo || publisher.scope.repoId!==1448506403 || publisher.targetBranch!=="main" ||
      ref?.repo!==publisher.scope.repoId || ref.account!==publisher.scope.actorId ||
      project?.recipe!=="vsemu-vue-site-v1" ||
      subject.scope!==JSON.stringify([ledger?.server,ref.app,ref.account,ref.installation,ref.repo,repo,
        ref.generation,"main",ledger?.defaultClass]) ||
      subject.issue!==project.vsemuCatalogCard?.number || subject.issueId!==project.vsemuCatalogCard?.issueId ||
      subject.capability!==project.vsemuCatalogCard?.capability ||
      !uuid.test(subject.batch) || !sha.test(subject.revision) || !sha.test(subject.tree) ||
      !hash.test(subject.artifact) || !hash.test(subject.capability) || !hash.test(subject.hostFailure) || !hash.test(subject.hostIntent) || !hash.test(subject.priorServed) ||
      !Number.isSafeInteger(subject.pull) || subject.pull<1)
    throw Error("Vsemu host cannot attest this published closure scope");

  const directory = project.vsemuDevRoot;
  const artifactRoot = project.vsemuArtifactRoot;
  await requireVsemuDevLock(directory);
  const paths = [join(exchange,"migration-holds",repo),join(exchange,"revoked",repo)];
  const authorize = async () => {
    for (const path of paths) {
      const status = await lstat(path).catch(error=>{ if (error.code!=="ENOENT") throw error; });
      if (status) throw Error("Vsemu publication is held or has a revoked grant");
    }
  };
  const target = "releases/jam-"+subject.revision+"-"+subject.artifact.slice(0,16)+"/dist";
  const binding = {version:1,batch:subject.batch,generation:ref.generation,capability:subject.capability,
    sha:subject.revision,artifact:{digest:subject.artifact,tree:subject.tree},target};
  const originalPath = join(artifactRoot,".dev-intent",subject.batch+"-proof-outcome.json");
  const checkOriginal = async () => {
    const original = await protectedBytes(originalPath);
    const outcome = JSON.parse(original);
    if (digest(original)!==subject.hostFailure || !isDeepStrictEqual(outcome.identity,binding) ||
        typeof outcome.failure!=="string" || !outcome.failure || outcome.evidence)
      throw Error("Original Vsemu host failure changed before assisted completion");
  };
  await authorize();
  await checkOriginal();
  const originalIntent = join(artifactRoot,".dev-intent",subject.batch+".json");
  const original = await protectedBytes(originalIntent);
  const intent = JSON.parse(original);
  const previous = intent.previous;
  const checkPointers = async () => {
    if (digest(await protectedBytes(originalIntent))!==subject.hostIntent ||
        !isDeepStrictEqual(intent.identity,binding) || typeof previous!=="string" ||
        !devReleasePath.test(previous) || previous===target ||
        await readlink(join(directory,"previous"))!==previous ||
        await readlink(join(directory,"current"))!==target ||
        await realpath(join(directory,target))!==join(directory,target) ||
        await realpath(join(directory,previous))!==join(directory,previous))
      throw Error("Vsemu Dev current or rollback pointer changed");
  };
  await checkPointers();

  const transport = await openCiPublisher(publisher);
  const api = path=>transport.api(path);
  const publication = await confirmIntegrationPublication(repo,subject.revision,api,{targetBranch:"main",requireCurrent:true});
  const pull = await api("repos/"+repo+"/pulls/"+subject.pull);
  if (publication.number!==subject.pull || pull.head?.repo?.id!==ref.repo || pull.base?.repo?.id!==ref.repo ||
      pull.head?.sha!==subject.revision || pull.merge_commit_sha!==subject.revision ||
      pull.merged!==true)
    throw Error("No exact original Vsemu integration PR");
  const artifact = binding.artifact;
  await confirmedVsemuArtifact(project,subject.revision,artifact);
  const installed = join(directory,dirname(target));
  const manifest = await verifyVsemuArtifact(installed,subject.revision,artifact.tree);
  if (manifest.digest!==artifact.digest) throw Error("Installed Vsemu public bytes differ from review");
  const name = "jam-vsemu-browser-"+digest(raw).slice(0,20);
  const evidence = await proveVsemuServedDev(installed,manifest,project.image,name);
  if (evidence.catalog?.revision!==subject.revision || evidence.catalog.tree!==artifact.tree ||
      evidence.catalog.artifact!==artifact.digest || evidence.catalog.check!=="home-family-draft-navigation" ||
      evidence.served!==subject.priorServed ||
      (await api("repos/"+repo+"/git/ref/heads/main")).object?.sha!==subject.revision)
    throw Error("Live Vsemu host cannot attest the currently published artifact");
  await checkPointers();
  await checkOriginal();
  await authorize();
  return {version:1,subject:digest(raw),pull:publication.number,main:subject.revision,target,previous,
    observedAt:new Date().toISOString(),served:evidence.served,container:evidence.container};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  if (process.argv.length!==5) throw Error("Expected protected subject, publisher config and exchange directory");
  console.log(JSON.stringify(await verifyPublishedVsemuHost(...process.argv.slice(2))));
}
