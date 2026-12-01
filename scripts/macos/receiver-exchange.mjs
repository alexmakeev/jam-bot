import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, rename, rm, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";

const defaultSeedLimit = 32 * 1024 * 1024;
export const vsemuSeedLimit = 128 * 1024 * 1024;
const outputs = new Map([
  ["answer.json",4 * 1024 * 1024],

  ["workspace-reads.jsonl",2 * 1024 * 1024],
  ["progress.json",512 * 1024],
]);
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const sourceFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const newFileFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const fdPath = file => "/proc/self/fd/" + file.fd;
const sameFile = (left,right) => left.dev===right.dev && left.ino===right.ino;
const knownRequest = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

function receiverDirectory(info, uid, gid) {
  return info.isDirectory() && info.uid===uid && info.gid===gid && (info.mode & 0o777)===0o700;
}

async function inputFile(path, max, uid=0, gid) {
  const descriptor = await open(path,sourceFlags);
  try {
    const info = await descriptor.stat();
    if (!info.isFile() || info.nlink!==1 || info.uid!==uid || (gid!==undefined && info.gid!==gid) || (info.mode & 0o022) || info.size>max)
      throw Error("Unsafe host output source");
    const bytes = await descriptor.readFile();
    if (bytes.length!==info.size || bytes.length>max) throw Error("Host output source changed");
    return bytes;
  } finally { await descriptor.close(); }
}

async function privateFile(path, bytes, group) {
  const descriptor = await open(path,newFileFlags,0o600);
  try {
    const info = await descriptor.stat();
    if (!info.isFile() || info.nlink!==1 || info.uid!==0 || (info.mode & 0o077))
      throw Error("Unsafe private host exchange stage");
    await descriptor.writeFile(bytes);
    if (group!==undefined) {
      await descriptor.chown(0,group);
      await descriptor.chmod(0o640);
    }
    await descriptor.sync();
  } finally { await descriptor.close(); }
}

async function streamBundle(path, destination, limit, {uid,gid,group,kind}) {
  const source = await open(path,sourceFlags);
  try {
    const before = await source.stat({bigint:true});
    if (!before.isFile() || before.nlink!==1n || before.uid!==BigInt(uid) ||
        (gid!==undefined && before.gid!==BigInt(gid)) || (before.mode & 0o022n))
      throw Error(kind==="Seed" ? "Unsafe host output source" : "Unsafe receiver candidate bundle");
    if (before.size>BigInt(limit)) throw Error(kind+" bundle exceeds configured byte limit");
    const output = await open(destination,(newFileFlags & ~constants.O_WRONLY) | constants.O_RDWR,0o600);
    try {
      const initial = await output.stat();
      if (!initial.isFile() || initial.nlink!==1 || initial.uid!==0 || (initial.mode & 0o077))
        throw Error("Unsafe private host exchange stage");
      const digest = createHash("sha256");
      let bytes = 0n;
      for await (const chunk of source.createReadStream({autoClose:false,highWaterMark:64*1024})) {
        bytes += BigInt(chunk.length);
        if (bytes>before.size || bytes>BigInt(limit)) throw Error(kind+" bundle source changed");
        digest.update(chunk);
        await output.writeFile(chunk);
      }
      const after = await source.stat({bigint:true});
      if (bytes!==before.size || after.size!==before.size || after.mode!==before.mode || after.uid!==before.uid ||
          after.gid!==before.gid || after.nlink!==before.nlink || after.mtimeNs!==before.mtimeNs ||
          after.ctimeNs!==before.ctimeNs)
        throw Error(kind+" bundle source changed");
      const verified = createHash("sha256");
      let outputSize = 0n;
      for await (const chunk of output.createReadStream({autoClose:false,start:0,highWaterMark:64*1024})) {
        outputSize += BigInt(chunk.length);
        if (outputSize>bytes) throw Error(kind+" bundle output changed");
        verified.update(chunk);
      }
      const sha256 = digest.digest("hex");
      if (outputSize!==bytes || verified.digest("hex")!==sha256) throw Error(kind+" bundle output changed");
      if (group!==undefined) {
        await output.chown(0,group);
        await output.chmod(0o640);
        await output.sync();
      }
      return {sha256,size:Number(bytes)};
    } finally { await output.close(); }
  } finally { await source.close(); }
}

// Bind the original receiver-owned request inode. Root stages bytes outside the
// receiver's writable directory and publishes only the four exchange outputs.
export async function withReceiverExchangeOutputs({root,dir,uid,gid,seedLimit=defaultSeedLimit}, action) {
  if (process.platform!=="linux" || process.getuid?.()!==0 || dirname(dir)!==root || !knownRequest.test(basename(dir)))
    throw Error("Cross-UID broker output requires its dedicated Linux root publisher");
  if (seedLimit!==defaultSeedLimit && seedLimit!==vsemuSeedLimit) throw Error("Invalid scoped seed bundle limit");
  const parent=dirname(root), temporary=tmpdir();
  const [parentInfo,temporaryInfo] = await Promise.all([lstat(parent),lstat(temporary)]);
  if (!parentInfo.isDirectory() || parentInfo.uid!==0 || (parentInfo.mode & 0o022) || await realpath(parent)!==parent ||
      !temporaryInfo.isDirectory() || temporaryInfo.uid!==0 || (temporaryInfo.mode & 0o077) || await realpath(temporary)!==temporary)
    throw Error("Cross-UID broker output needs protected host staging");

  const rootFd = await open(root,directoryFlags);
  let requestFd;
  let privateStage;
  try {
    const rootInfo=await rootFd.stat();
    requestFd=await open(join(fdPath(rootFd),basename(dir)),directoryFlags);
    const requestInfo=await requestFd.stat();
    if (!receiverDirectory(rootInfo,uid,gid) || !receiverDirectory(requestInfo,uid,gid) ||
        rootInfo.dev!==requestInfo.dev || requestInfo.dev!==temporaryInfo.dev)
      throw Error("Unsafe receiver exchange directory or output filesystem");
    const assertPlacement = async () => {
      const [visibleRoot,visibleRequest] = await Promise.all([lstat(root),lstat(dir)]);
      if (!receiverDirectory(visibleRoot,uid,gid) || !receiverDirectory(visibleRequest,uid,gid) ||
          !sameFile(rootInfo,visibleRoot) || !sameFile(requestInfo,visibleRequest))
        throw Error("Receiver exchanged its attached request directory");
    };
    await assertPlacement();
    privateStage=await mkdtemp(join(temporary,".receiver-output-"));
    const target=fdPath(requestFd);
    let outputIndex=0;
    const publish = async (name, value) => {
      const limit=outputs.get(name);
      const bytes=Buffer.isBuffer(value) ? value : Buffer.from(value);
      if (!limit || bytes.length>limit) throw Error("File is outside the scoped receiver output");
      const source=join(privateStage,String(outputIndex++));
      await privateFile(source,bytes,gid);
      await assertPlacement();
      await rename(source,join(target,name));
    };
    const readClaim = () => inputFile(join(target,"answer.tmp"),outputs.get("answer.json"));
    return await action({
      publish,
      async request() { return JSON.parse(await inputFile(join(target,"request.json"),3*1024*1024,uid,gid)); },
      async candidate() {
        const staged=join(privateStage,"candidate.bundle");
        await assertPlacement();
        await streamBundle(join(target,"candidate.bundle"),staged,seedLimit,{uid,gid,kind:"Candidate"});
        await assertPlacement();
        return staged;
      },
      async seed(path) {
        const staged=join(privateStage,String(outputIndex++));
        const bundle=await streamBundle(path,staged,seedLimit,{uid:0,group:gid,kind:"Seed"});
        await assertPlacement();
        await rename(staged,join(target,"seed.bundle"));
        return bundle;
      },
      async discardClaim() {
        await assertPlacement();
        await unlink(join(target,"answer.tmp")).catch(error=>{if(error.code!=="ENOENT")throw error;});
      },
      async reply(value) {
        const bytes=Buffer.from(value);
        if (bytes.length>outputs.get("answer.json")) throw Error("Receiver reply is too large");
        await assertPlacement();
        await privateFile(join(target,"answer.tmp"),bytes);
        await publish("answer.json",bytes);
      },
      readClaim,
    });
  } finally {
    try {
      if (privateStage) await rm(privateStage,{recursive:true,force:true});
    } finally {
      try { await requestFd?.close(); }
      finally { await rootFd.close(); }
    }
  }
}
