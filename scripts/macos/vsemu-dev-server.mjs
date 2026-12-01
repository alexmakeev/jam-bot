import { createHash } from "node:crypto";
import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";

export const devReleasePath = /^releases\/[a-zA-Z0-9_-]+(?:\/dist)?$/;
const asset = /^assets\/releases\/([0-9]{4}(?:-[0-9]{2}){2}_[0-9]{2}(?:-[0-9]{2}){2}-[a-f0-9]{20})\/(?:[a-zA-Z0-9_+.-]+\/)*[a-zA-Z0-9_+.-]+$/;
export const devAssetRelease = path =>
  path.length <= 240 && !path.split("/").some(part=>part.startsWith(".")) ? asset.exec(path)?.[1] : undefined;
export const retainedAssetsName = "retained-assets";
const mime = {
  ".html":"text/html; charset=utf-8",".js":"text/javascript; charset=utf-8",
  ".css":"text/css; charset=utf-8",".json":"application/json",
  ".webp":"image/webp",".png":"image/png",".svg":"image/svg+xml",".woff2":"font/woff2",
};

async function readBounded(file, limit) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || await realpath(file) !== file)
    throw Error("Unsafe public Dev path");
  return readFile(file);
}

export async function readVsemuDevRequest(directory, url) {
  const requested = decodeURIComponent(new URL(url,"http://localhost").pathname);
  const path = requested.slice(1) + (requested.endsWith("/") ? "index.html" : "");
  const release = devAssetRelease(path);
  const contentType = mime[extname(path)];
  if (!contentType || (!release && path !== "index.html" && path !== "sw.js"))
    throw Error("Unknown public Dev path");
  const target = await readlink(join(directory,"current"));
  if (!devReleasePath.test(target)) throw Error("Invalid active Dev release");
  if (release) {
    const archived = await readBounded(join(directory,retainedAssetsName,release+".json"),512*1024)
      .catch(error=>{ if (error.code!=="ENOENT") throw error; });
    if (archived) {
      const row = JSON.parse(archived);
      const hash = Object.hasOwn(row.files ?? {},path) && row.files[path];
      if (row.version!==1 || !devReleasePath.test(row.target) || !/^[a-f0-9]{64}$/.test(hash))
        throw Error("Unknown retained Dev path");
      const data = await readBounded(join(directory,row.target,path),8*1024*1024);
      if (createHash("sha256").update(data).digest("hex")!==hash)
        throw Error("Retained Dev asset bytes changed");
      return {data,contentType,cacheControl:"public, max-age=31536000, immutable"};
    }
  }
  return {data:await readBounded(join(directory,target,path),8*1024*1024),
    contentType,cacheControl:release ? "public, max-age=31536000, immutable" : "no-cache"};
}

if (process.argv[1] && pathToFileURL(await realpath(process.argv[1])).href === import.meta.url) {
  const current = process.env.SITE_ROOT ?? "/site/current";
  if (!isAbsolute(current) || basename(current)!=="current") throw Error("Expected the installed Vsemu Dev pointer");
  const directory = await realpath(dirname(current));
  createServer(async (req,res) => {
    try {
      if (!["GET","HEAD"].includes(req.method)) {res.writeHead(405); return res.end();}
      const {data,contentType,cacheControl} = await readVsemuDevRequest(directory,req.url);
      res.writeHead(200,{"Content-Type":contentType,"Cache-Control":cacheControl,"X-Content-Type-Options":"nosniff"});
      res.end(req.method==="HEAD" ? undefined : data);
    } catch {
      res.writeHead(404,{"Cache-Control":"no-cache"});
      res.end("Not found");
    }
  }).listen(4183,"0.0.0.0");
}
