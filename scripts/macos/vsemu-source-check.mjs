import { spawnSync } from "node:child_process";

const paths = JSON.parse(process.env.JAM_VSEMU_SOURCES ?? "null");
if (!Array.isArray(paths) || !paths.length || paths.length > 160 ||
    paths.some(path => typeof path !== "string" ||
      !/^(?:src|scripts)\/[a-zA-Z0-9_-]+\.(?:m?js|py)$/.test(path)))
  throw Error("Invalid Vsemu source syntax inputs");

const scripts = paths.filter(path => !path.endsWith(".py"));
const python = paths.filter(path => path.endsWith(".py"));
for (const path of scripts) {
  const result = spawnSync("node", ["--check",path], {encoding:"utf8", timeout:5000, maxBuffer:256*1024});
  if (result.error || result.status!==0) throw Error("Vsemu JavaScript syntax check failed: "+path+"\n"+(result.stderr??"").slice(-500));
}
if (python.length) {
  const result = spawnSync("python3", ["-I","-B","-c",`
from pathlib import Path
import sys
for path in sys.argv[1:]:
    compile(Path(path).read_bytes(), path, "exec")
`, ...python], {encoding:"utf8", timeout:5000, maxBuffer:256*1024});
  if (result.error || result.status!==0) throw Error("Vsemu Python syntax check failed\n"+(result.stderr??"").slice(-500));
}
