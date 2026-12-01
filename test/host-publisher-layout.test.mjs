import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const source = fileURLToPath(new URL("..", import.meta.url));
const helper = join(source, "scripts/install-publisher-layout.mjs");
const smoke = "own-management-smoke.mjs";
const closure = "vsemu-published-closure.mjs";

async function layout(t) {
  const root = await mkdtemp(join(tmpdir(), "jam-publisher-layout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const compiled = join(root, "compiled");
  const publisher = join(root, "publisher");
  const onboarding = join(root, "ci-onboarding");
  await mkdir(compiled);
  await mkdir(publisher);
  const install = (mode, checkout = source) => spawnSync(process.execPath, [
    helper, checkout, compiled, publisher, onboarding, mode,
  ], { encoding: "utf8" });
  return { compiled, publisher, onboarding, install };
}

for (const mode of ["0600", "0700"]) {
  test(`publisher layout installs compiled management smoke and preserves unmanaged data (${mode})`, async t => {
    const { compiled, publisher, onboarding, install } = await layout(t);
    const config = join(publisher, "config.json");
    const local = join(publisher, "local.txt");
    const installed = join(publisher, smoke);
    const smokeBytes = await readFile(join(source, "scripts/macos", smoke));
    await writeFile(config, "configuration");
    await writeFile(local, "unmanaged");
    await writeFile(installed, "stale");
    for (const name of ["broker-approval.js", "continuous-task.js", "continuous-task-ledger.js", "profile-card.js", "project-values-reader.js", "vsemu-browser-binding.js", "vsemu-validation.js"]) {
      await writeFile(join(compiled, name), name === "vsemu-validation.js"
        ? 'export const vsemuRecipe="fixture", vsemuTestPaths=[], vsemuTestPath=()=>false;'
        : name);
    }
    for (let pass = 0; pass < 2; pass++) {
      const result = install(mode);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(await readFile(installed), smokeBytes);
      assert.equal((await stat(installed)).mode & 0o777, Number.parseInt(mode, 8));
      assert.equal((await stat(join(publisher, "profile-broker.mjs"))).mode & 0o777, Number.parseInt(mode, 8));
      const installedClosure = join(publisher, closure);
      assert.deepEqual(await readFile(installedClosure), await readFile(join(source, "scripts/macos", closure)));
      assert.equal((await stat(installedClosure)).mode & 0o777, Number.parseInt(mode, 8));
      const loaded = spawnSync(process.execPath, ["--input-type=module", "-e",
        'const m = await import(process.env.JAM_TEST_INSTALLED_MODULE); if (typeof m.verifyPublishedVsemuHost !== "function") process.exit(1);'],
        {encoding:"utf8",env:{...process.env,JAM_TEST_INSTALLED_MODULE:pathToFileURL(installedClosure).href}});
      assert.equal(loaded.status, 0, loaded.stderr);
      for (const input of ["unit-reporter.mjs", "vsemu-build-export.mjs", "vsemu-candidate-browser.mjs",
        "vsemu-source-check.mjs", "vsemu-unit-tests.mjs"]) {
        assert.equal((await stat(join(publisher,input))).mode & 0o777, 0o644, input);
        assert.deepEqual(await readFile(join(publisher,input)), await readFile(join(source,"scripts/macos",input)));
      }
      const runtime = join(publisher, "runtime");
      assert.equal((await stat(join(runtime,"vsemu-validation.js"))).mode & 0o777,0o644);
      assert.deepEqual(await readFile(join(runtime,"vsemu-validation.js")),await readFile(join(compiled,"vsemu-validation.js")));
      assert.equal((await stat(runtime)).mode & 0o777,0o700);
      assert.deepEqual(JSON.parse(await readFile(join(runtime, "package.json"), "utf8")), { type: "module" });
      assert.equal(await readFile(join(runtime, "profile-card.js"), "utf8"), "profile-card.js");
      const transport = "publisher-transport.mjs";
      assert.deepEqual(await readFile(join(onboarding, transport)),
        await readFile(join(source, "scripts/ci-onboarding", transport)));
      assert.equal((await stat(join(runtime, "profile-card.js"))).mode & 0o777, 0o600);
      assert.equal((await stat(join(onboarding, transport))).mode & 0o777, 0o600);
      assert.equal(await readFile(config, "utf8"), "configuration");
      assert.equal(await readFile(local, "utf8"), "unmanaged");
      for (const directory of [publisher, runtime, onboarding]) {
        assert.ok((await readdir(directory)).every(file => !file.endsWith(".tmp")));
      }
    }
  });
}

test("incomplete source or build input leaves the existing publisher layout intact", async t => {
  const { publisher, install } = await layout(t);
  const existing = join(publisher, "profile-broker.mjs");
  await writeFile(existing, "previous publisher");
  for (const checkout of [source, publisher]) {
    const result = install("0600", checkout);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ENOENT/);
    assert.equal(await readFile(existing, "utf8"), "previous publisher");
    assert.deepEqual(await readdir(publisher), ["profile-broker.mjs"]);
  }
});

async function upgradeGuard(t, platform) {
  const root = await mkdtemp(join(tmpdir(), "jam-publisher-upgrade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const config = join(root, "service.env");
  const trace = join(root, "trace");
  await mkdir(bin);
  await mkdir(home);
  await writeFile(config, "");
  const command = (name, code) => writeFile(join(bin, name), "#!/bin/bash\n" + code, { mode: 0o700 });
  await command("docker", 'printf "docker\\n" >> "$TRACE"\nprintf "fixture-image\\n"\n');
  await command("gh", 'printf "preflight\\n" >> "$TRACE"\nexit 77\n');
  await command("node", 'printf "preflight\\n" >> "$TRACE"\nexit 77\n');
  await command("launchctl", 'printf "launchctl\\n" >> "$TRACE"\nexit "$STATE"\n');
  await command("systemctl", [
    'if [[ "$2" != show ]]; then exit 1; fi',
    'printf "%s\\n" "$5" >> "$TRACE"',
    'if [[ "$STATE" == error ]]; then exit 78; fi',
    'if [[ "$5" == jam-bot-publisher.timer ]]; then echo "$STATE"; else echo "$SERVICE"; fi',
  ].join("\n") + "\n");
  const mac = platform === "macos";
  const publisher = mac ? join(home, "Library/Application Support/JAM-Bot/profile-broker") :
    join(home, ".jam-bot/service/publisher");
  const script = join(source, "scripts", platform, mac ? "install-profile-broker.sh" : "install-service.sh");
  const args = mac ? ["fixture/repo", "fixture-image"] : [config];
  const run = async (state, service = "inactive") => {
    await writeFile(trace, "");
    const result = spawnSync("/bin/bash", [script, ...args], {
      encoding: "utf8",
      env: { ...process.env, HOME: home, PATH: bin + ":/usr/bin:/bin", JAM_HOST_NODE: join(bin, "node"),
        TRACE: trace, STATE: state, SERVICE: service },
    });
    return { result, steps: (await readFile(trace, "utf8")).trim().split("\n").filter(Boolean) };
  };
  return { publisher, run };
}

test("Mac installer permits a fresh or unloaded publisher and refuses unknown or loaded state", async t => {
  const { publisher, run } = await upgradeGuard(t, "macos");
  const fresh = await run("0");
  assert.deepEqual(fresh.steps, ["docker", "docker", "preflight"]);
  await mkdir(publisher, { recursive: true });
  const config = join(publisher, "config.json");
  await writeFile(config, "existing");
  for (const status of ["0", "78"]) {
    const blocked = await run(status);
    assert.equal(blocked.result.status, 1);
    assert.deepEqual(blocked.steps, ["docker", "launchctl"]);
    assert.equal(await readFile(config, "utf8"), "existing");
  }
  const stopped = await run("113");
  assert.deepEqual(stopped.steps, ["docker", "launchctl", "docker", "preflight"]);
});

test("Linux installer requires a stopped timer and an inactive publisher before writing", async t => {
  const { publisher, run } = await upgradeGuard(t, "linux");
  const fresh = await run("active");
  assert.deepEqual(fresh.steps, ["preflight"]);
  await mkdir(publisher, { recursive: true });
  const entrypoint = join(publisher, "profile-broker.mjs");
  await writeFile(entrypoint, "previous");
  for (const [timer, service] of [["active", "inactive"], ["error", "inactive"], ["inactive", "active"]]) {
    const blocked = await run(timer, service);
    assert.equal(blocked.result.status, 1);
    assert.doesNotMatch(blocked.steps.join(" "), /preflight/);
    assert.equal(await readFile(entrypoint, "utf8"), "previous");
  }
  const stopped = await run("inactive");
  assert.deepEqual(stopped.steps, ["jam-bot-publisher.timer", "jam-bot-publisher.service", "preflight"]);
});
