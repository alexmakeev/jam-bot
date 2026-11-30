import type { Topic } from "./intake-journal.js";

export const vsemuRepositoryId = 1448506403;
export const vsemuRecipe = "vsemu-vue-site-v1";
export const vsemuTestPaths = [
	"scripts/test-analytics.mjs",
	"scripts/test-catalog-schema.mjs",
	"scripts/test-daily-plan.mjs",
	"scripts/test-offline-games.mjs",
	"scripts/test-progress.mjs",
	"scripts/test-icon-bounds.py",
] as const;

export const vsemuTestPath = (path: string) =>
	vsemuTestPaths.some(entry => entry === path);

export const usesVsemuValidation = (topic: Topic) =>
	topic.continuous?.repoId === vsemuRepositoryId && topic.repository === "alexmakeev/vsemu-ru";
