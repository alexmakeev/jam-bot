export function retiredRepositoryIds(env: NodeJS.ProcessEnv) {
	const value = env.JAM_RETIRED_REPOSITORY_IDS;
	const ids = value === undefined ? [] : value.split(",").map(Number);
	if (ids.some((id) => !Number.isSafeInteger(id) || id < 1)) throw new Error("Invalid retired repository scope");
	return new Set(ids);
}
