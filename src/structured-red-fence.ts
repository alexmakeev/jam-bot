import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { connect } from "node:net";
import type { ManagerIdentity } from "./manager-rotation.js";
import { structuredActorPort } from "./structured-actor-protocol.js";

export function idleActorMac(direction: "request" | "response", request: {boot: string; nonce: string}, key: string | Buffer) {
  return createHmac("sha256", key).update(JSON.stringify(["idle-red-recovery", direction, request.boot, request.nonce])).digest("hex");
}

export async function verifyIdleActor(host: string, boot: string, key: string) {
  const request = {boot, nonce: randomUUID()};
  const expected = idleActorMac("response", request, key);
  await new Promise<void>((resolve, reject) => {
    const socket = connect({host, port:structuredActorPort});
    let bytes = "";
    socket.setTimeout(3000, () => socket.destroy(Error("Actor drain acknowledgment timed out")));
    socket.on("error", reject);
    socket.on("data", chunk => {
      bytes += String(chunk);
      if (bytes.length > 65) socket.destroy(Error("Invalid actor drain acknowledgment"));
    });
    socket.once("connect", () => socket.write(JSON.stringify({idle: request, proof: idleActorMac("request", request, key)}) + "\n"));
    socket.once("end", () => {
      const result = Buffer.from(bytes);
      const proof = Buffer.from(expected + "\n");
      if (result.length === proof.length && timingSafeEqual(result, proof)) resolve();
      else reject(Error("Actor drain acknowledgment differs"));
    });
    socket.once("close", () => reject(Error("Actor did not prove idle ownership")));
  });
}

export async function readRedFence(file: string | undefined, build: string, issue: number, priorInput: string, owner: ManagerIdentity) {
  if (!file || await realpath(file) !== file) throw Error("Assisted RED requires the private stopped-actor attestation");
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || ![0, process.getuid?.()].includes(stat.uid))
    throw Error("Stopped-actor attestation is outside private custody");
  const proof = JSON.parse(await readFile(file, "utf8"));
  if (proof.build !== build || proof.issue !== issue || proof.priorInput !== priorInput ||
    proof.actor !== owner.actor || proof.session !== owner.session || proof.generation !== owner.generation ||
    !/^[a-f0-9]{64}$/.test(proof.stoppedActor) || !/^[a-f0-9-]{36}$/.test(proof.replacementBoot))
    throw Error("Stopped actor attestation differs from the saved RED owner");
  return proof.replacementBoot as string;
}


export async function verifyRedActorFence(
  retry: Pick<import("./development-red-retry.js").RedRetry, "build" | "issue" | "priorInput" | "originalOwner">,
  bind: {host: string; keyFile: string},
) {
  const boot = await readRedFence(process.env.JAM_DEV_RED_RECOVERY_FENCE_FILE,retry.build,retry.issue,retry.priorInput,retry.originalOwner);
  await verifyIdleActor(bind.host,boot,(await readFile(bind.keyFile,"utf8")).trim());
}
