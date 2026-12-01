import { spawnSync } from "node:child_process";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const result = spawnSync("node", ["scripts/build.mjs"], {stdio: ["ignore", 2, 2], timeout: 45000});
if (result.error || result.status !== 0) throw Error("Vsemu Vue build failed");
const limits = {bytes: 28 * 1024 * 1024, files: 2000, file: 8 * 1024 * 1024};
let bytes = 0, files = 0;
async function exportFiles(root, path = "") {
  const absolute = join(root, path);
  const info = await lstat(absolute);
  if (info.isDirectory()) {
    for (const name of (await readdir(absolute)).sort())
      await exportFiles(root, path ? path + "/" + name : name);
    return;
  }
  if (!info.isFile() || info.nlink !== 1 || info.size > limits.file ||
      ++files > limits.files || (bytes += info.size) > limits.bytes)
    throw Error("Vsemu artifact exceeds supported file bounds");
  const content = await readFile(absolute);
  await new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify([path, content.toString("base64")]) + "\n",
      error => error ? reject(error) : resolve());
  });
}

await exportFiles("dist");
