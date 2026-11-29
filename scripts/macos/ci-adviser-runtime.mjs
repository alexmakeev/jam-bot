import { addAbortListener } from "node:events";

const providers = {
  codex: { name: "codex", segment: 92, home: "/home/jam/.codex", model: "gpt-6.2-sol" },
  antigravity: { name: "argon", segment: 94, home: "/home/jam", model: "gemini-3.8-flash-low" },
};
const pending = new Map();

export function ciAdviserRuntime(profile) {
  const ciVolume = typeof profile.volume === "string" && profile.volume.startsWith("jam-ci-");
  if (profile.macCi === undefined && !ciVolume) return;
  const provider = providers[profile.provider];
  if (profile.macCi !== true || profile.linuxService || process.platform !== "darwin" ||
      !provider || profile.volume !== "jam-ci-" + provider.name + "-home" ||
      profile.model !== provider.model || (profile.provider === "codex" ? profile.effort !== "low" : profile.effort !== undefined))
    throw Error("Invalid isolated Mac CI adviser profile");
  const proxy = "http://10.209." + provider.segment + ".3:3130";
  return {
    lock: provider.home + "/.jam-ci-auth.lock",
    arguments: [
      "--network", "jam-ci-" + provider.name + "-control",
      "--ip", "10.209." + provider.segment + ".2",
      "--log-driver", "none",
      "--env", "HTTPS_PROXY=" + proxy,
      "--env", "HTTP_PROXY=" + proxy,
      "--env", "NO_PROXY=localhost,127.0.0.1",
    ],
  };
}

export async function withCiAdviser(profile, signal, run, observe) {
  if (!ciAdviserRuntime(profile)) return run();
  signal.throwIfAborted();
  const time = { queuedAt: new Date().toISOString() };
  observe?.({ ...time });
  const previous = pending.get(profile.volume) ?? Promise.resolve();
  let release;
  const lease = new Promise(resolve => { release = resolve; });
  const tail = previous.then(() => lease);
  pending.set(profile.volume, tail);
  void tail.then(() => {
    if (pending.get(profile.volume) === tail) pending.delete(profile.volume);
  });
  let listener;
  try {
    const cancelled = new Promise((_, reject) => {
      listener = addAbortListener(signal, () => reject(signal.reason));
    });
    await Promise.race([previous, cancelled]);
    signal.throwIfAborted();
    const acquired = performance.now();
    time.acquiredAt = new Date().toISOString();
    observe?.({ ...time });
    try {
      return await run();
    } finally {
      time.releasedAt = new Date().toISOString();
      time.elapsedMs = Math.round(performance.now() - acquired);
      observe?.({ ...time });
    }
  } finally {
    listener?.[Symbol.dispose]();
    release();
  }
}
