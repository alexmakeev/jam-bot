type CiRepository = { id: number; full_name: string; private: boolean };
type CiInstallation = {
	id: number;
	app_id: number;
	account: { id: number };
	repository_selection: string;
	suspended_at: string | null;
	permissions: Record<string, string>;
	events: string[];
};
type Scope = {
	appId: number;
	installationId: number;
	ownerId: number;
	repository: CiRepository;
	devRepositoryIds: readonly number[];
	history: { notice?: { issue: number; id: number; authorId: number }; freshIssues: readonly number[] };
};

export function configuredCiScope(env: NodeJS.ProcessEnv): Scope | undefined {
	if (env.JAM_CI_ONBOARDING_SCOPE === undefined) return;
	const scope = JSON.parse(env.JAM_CI_ONBOARDING_SCOPE) as Scope;
	const validId = (id: number) => Number.isSafeInteger(id) && id > 0;
	if (
		!scope ||
		![
			scope.appId,
			scope.installationId,
			scope.ownerId,
			scope.repository?.id,
		].every(validId) ||
		!/^[\w.-]+\/[\w.-]+$/.test(scope.repository.full_name) ||
		!scope.repository.private ||
		!Array.isArray(scope.devRepositoryIds) ||
		!scope.devRepositoryIds.length ||
		!scope.devRepositoryIds.every(validId) ||
		scope.devRepositoryIds.includes(scope.repository.id) ||
		!scope.history ||
		!Array.isArray(scope.history.freshIssues) || scope.history.freshIssues.length > 15 ||
		!scope.history.freshIssues.every(validId) ||
		(scope.history.notice !== undefined && (!scope.history.notice ||
			![scope.history.notice.issue, scope.history.notice.id, scope.history.notice.authorId].every(validId) ||
			scope.history.freshIssues.includes(scope.history.notice.id))) ||
		String(scope.appId) !== env.JAM_GITHUB_APP_ID ||
		String(scope.installationId) !== env.JAM_INSTALLATION_ID ||
		env.JAM_REPOSITORY ||
		env.JAM_AUTO_CONNECT_ACCOUNT_IDS ||
		(env.JAM_ADDITIONAL_TOPICS && env.JAM_ADDITIONAL_TOPICS !== "[]")
	) {
		throw new Error("Invalid CI onboarding scope");
	}
	return scope;
}

export function verifyCiInstallation(
	scope: {
		appId: number;
		installationId: number;
		ownerId: number;
		repository: CiRepository;
		devRepositoryIds: readonly number[];
	},
	installation: CiInstallation,
	inventory: { total_count: number; repositories: CiRepository[] },
) {
	const [repository] = inventory.repositories;
	if (
		installation.id !== scope.installationId ||
		installation.app_id !== scope.appId ||
		installation.account.id !== scope.ownerId ||
		installation.repository_selection !== "selected" ||
		installation.suspended_at !== null ||
		installation.permissions.contents !== "read" ||
		installation.permissions.issues !== "write" ||
		Object.keys(installation.permissions).some(
			(name) =>
				!["contents", "issues", "metadata"].includes(name) ||
				(name === "metadata" && installation.permissions[name] !== "read"),
		) ||
		["issues", "issue_comment", "issue_dependencies"].some(
			(name) => !installation.events.includes(name),
		) ||
		inventory.total_count !== 1 ||
		inventory.repositories.length !== 1 ||
		!repository ||
		!Number.isSafeInteger(repository.id) ||
		repository.id < 1 ||
		repository.id !== scope.repository.id ||
		repository.full_name !== scope.repository.full_name ||
		!repository.private ||
		!scope.repository.private ||
		scope.devRepositoryIds.includes(repository.id)
	) {
		throw new Error(
			"GitHub installation does not match the selected CI repository scope",
		);
	}
	return {
		appId: scope.appId,
		installationId: installation.id,
		repositoryId: repository.id,
		repository: repository.full_name,
	};
}
