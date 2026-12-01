import { AssertionError } from "node:assert";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { vsemuTestPaths } from "./vsemu-validation.js";

const directory = process.cwd();
const requested = JSON.parse(process.env.JAM_VSEMU_TESTS ?? "null");
if (!Array.isArray(requested) || !requested.length ||
    new Set(requested).size !== requested.length || requested.some(path => !vsemuTestPaths.includes(path)))
  throw Error("Invalid fixed Vsemu test selection");

for (const path of requested) {
  test(path, {timeout: 20000}, async () => {
    if (path.endsWith(".mjs")) {
      await import(pathToFileURL(resolve(directory, path)).href);
      return;
    }
    const py = spawnSync("python3", ["-I", "-B", "-c", `
import runpy, sys, traceback
sys.path.insert(0, "/opt/vsemu/python")
try:
    runpy.run_path(sys.argv[1], run_name="__main__")
except AssertionError:
    traceback.print_exc()
    sys.exit(88)
except BaseException:
    traceback.print_exc()
    sys.exit(89)
`, path], { encoding: "utf8", timeout: 15000, maxBuffer: 256 * 1024 });
    if (py.status === 88)
      throw new AssertionError({message: py.stderr.trim().split("\n").at(-1)});
    if (py.error || py.status !== 0)
      throw Error("Pillow test setup or execution failed: " + (py.error?.message ?? py.stderr.slice(-500)));
  });
}
