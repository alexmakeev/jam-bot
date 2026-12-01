import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [root, compiled, publisher, onboarding, mode] = process.argv.slice(2);
if (process.argv.length !== 7 || ![root, compiled, publisher, onboarding].every(Boolean) ||
    !["0600", "0700"].includes(mode)) {
  throw Error("Usage: install-publisher-layout.mjs SOURCE_ROOT COMPILED_SRC PUBLISHER_DIR ONBOARDING_DIR 0600|0700");
}

const hostModules = [
  "antigravity-consultant.mjs",
  "calculator-deployment.mjs",
  "ci-adviser-runtime.mjs",
  "consultant-workspace.mjs",
  "consultants.mjs",
  "git-scope.mjs",
  "integration-pr.mjs",
  "linux-adviser-runtime.mjs",
  "own-management-smoke.mjs",
  "profile-broker.mjs",
  "profile-recipes.mjs",
  "receiver-exchange.mjs",
  "static-quality.mjs",
  "unit-reporter.mjs",
  "validation-recovery.mjs",
  "vsemu-browser-bridge.mjs",
  "vsemu-build-export.mjs",
  "vsemu-candidate-browser.mjs",
  "vsemu-dev-activation.mjs",
  "vsemu-dev-server.mjs",
  "vsemu-published-closure.mjs",
  "vsemu-source-check.mjs",
  "vsemu-unit-tests.mjs",
  "vsemu-validation.mjs",
];
const containerInputs = new Set([
  "unit-reporter.mjs",
  "vsemu-build-export.mjs",
  "vsemu-candidate-browser.mjs",
  "vsemu-source-check.mjs",
  "vsemu-unit-tests.mjs",
]);
const compiledModules = ["broker-approval.js", "continuous-task.js", "continuous-task-ledger.js", "profile-card.js", "project-values-reader.js", "vsemu-browser-binding.js", "vsemu-validation.js"];
const onboardingModules = [
  "app-publisher-credential.mjs",
  "app-publisher-git-helper.mjs",
  "publisher-preflight.mjs",
  "publisher-transport.mjs",
];
const runtime = join(publisher, "runtime");
const files = [
  ...hostModules.map(name => ({
    path: join(publisher, name),
    mode: containerInputs.has(name) ? 0o644 : Number.parseInt(mode, 8),
    bytes: readFileSync(join(root, "scripts/macos", name)),
  })),
  ...compiledModules.map(name => ({
    path: join(runtime, name),
    mode: name === "vsemu-validation.js" ? 0o644 : 0o600,
    bytes: readFileSync(join(compiled, name)),
  })),
  ...onboardingModules.map(name => ({
    path: join(onboarding, name),
    mode: 0o600,
    bytes: readFileSync(join(root, "scripts/ci-onboarding", name)),
  })),
  { path: join(runtime, "package.json"), mode: 0o600, bytes: '{"type":"module"}\n' },
];

const suffix = "." + randomUUID() + ".tmp";
const staged = [];
try {
  for (const file of files) {
    mkdirSync(dirname(file.path), { recursive: true, mode: 0o700 });
    const temporary = file.path + suffix;
    writeFileSync(temporary, file.bytes, { flag: "wx", mode: file.mode });
    staged.push([temporary, file.path]);
    chmodSync(temporary, file.mode);
  }
  for (const [temporary, destination] of staged) renameSync(temporary, destination);
} finally {
  for (const [temporary] of staged) rmSync(temporary, { force: true });
}
