import { readFile } from "node:fs/promises";
import { openCiPublisher } from "../ci-onboarding/publisher-transport.mjs";

const config = JSON.parse(await readFile(process.argv[2], "utf8")).scopedPublisher;
if (config?.scope?.repo !== "alexmakeev/jam-bot-sandbox" || config.scope.repoId !== 1457276329 ||
	config.scope.actorId !== 4517420 || config.appCredential?.reference?.provider !== "github-app")
	throw Error("Expected the enrolled Sandbox App publisher");
const { api, git } = await openCiPublisher(config);
const repo = "repos/" + config.scope.repo;
const permission = await api(repo + "/collaborators/alexmakeev/permission");
const known = await api(repo + "/issues/45");
const dev = await api(repo + "/git/ref/heads/dev");
const viaGit = await git(process.argv[3], ["ls-remote", "origin", "refs/heads/dev"]);
if (!["admin", "write"].includes(permission.permission) || known.number !== 45 ||
	viaGit !== dev.object.sha + "\trefs/heads/dev")
	throw Error("Sandbox publisher approval or Git/API ref readback differs");
console.log(JSON.stringify({ repository: config.scope.repoId, installation: config.appCredential.reference.installation, dev: dev.object.sha, readback: "verified" }));
