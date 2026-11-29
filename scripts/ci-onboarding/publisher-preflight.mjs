import { constants } from "node:fs";
import { open } from "node:fs/promises";

export async function ciPublisherPreflight(
	{ repo, repoId, actorId, devRepositoryIds, previousDev },
	api,
) {
	const id = (value) => Number.isSafeInteger(value) && value > 0;
	if (
		!/^[\w.-]+\/[\w.-]+$/.test(repo) ||
		!id(repoId) ||
		!id(actorId) ||
		!Array.isArray(devRepositoryIds) ||
		!devRepositoryIds.length ||
		!devRepositoryIds.every(id) ||
		devRepositoryIds.includes(repoId) ||
		!/^[a-f0-9]{40}$/.test(previousDev)
	)
		throw new Error("Invalid CI publisher scope");
	const actor = await api("user");
	const repository = await api(`repos/${repo}`);
	const ref = await api(`repos/${repo}/git/ref/heads/dev`);
	if (
		actor.id !== actorId ||
		repository.id !== repoId ||
		repository.full_name !== repo ||
		repository.private !== true ||
		repository.permissions?.push !== true ||
		ref.ref !== "refs/heads/dev" ||
		ref.object?.sha !== previousDev
	)
		throw new Error("CI publisher scope could not be confirmed");
	return { actorId, repoId, repo, expectedDev: previousDev };
}

export async function readCiPublisherCredential(path) {
	const file = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	let token;
	try {
		const stat = await file.stat();
		if (
			!stat.isFile() ||
			stat.uid !== process.getuid() ||
			stat.nlink !== 1 ||
			stat.mode & 0o077 ||
			stat.size > 512
		)
			throw new Error();
		token = (await file.readFile("utf8")).trim();
		if (!/^github_pat_[A-Za-z0-9_]+$/.test(token)) throw new Error();
	} catch {
		throw new Error("An isolated fine-grained CI credential is required");
	} finally {
		await file.close();
	}
	return token;
}

export async function withCiPublisherCredential(path, check) {
	const token = await readCiPublisherCredential(path);
	return check(async (route) => {
		try {
			const response = await fetch(`https://api.github.com/${route}`, {
				headers: {
					authorization: `Bearer ${token}`,
					accept: "application/vnd.github+json",
				},
				redirect: "error",
				signal: AbortSignal.timeout(10000),
			});
			if (!response.ok) throw new Error();
			return await response.json();
		} catch {
			throw new Error("CI publisher readback unavailable");
		}
	});
}
