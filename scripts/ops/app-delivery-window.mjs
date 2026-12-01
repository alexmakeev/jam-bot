#!/usr/bin/env node
import { createPrivateKey } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import {
  completeDeliveryCoverage, DeliveryReplayJournal, reconcileDeliveryWindow,
  replayDeliveryWindow, scanDeliveryWindow, windowSchema,
} from "../../dist/src/app-delivery-window.js";
import { sharedAppJwt } from "../../dist/src/shared-app-authority.js";

async function protectedFile(path, max, key=false) {
  if (!isAbsolute(path) || await realpath(path)!==path) throw Error("Use a canonical protected file path");
  const info=await lstat(path);
  if (!info.isFile() || info.nlink!==1 || ![0,process.getuid?.()].includes(info.uid) ||
      (info.mode & (key?0o027:0o022)) || info.size>max) throw Error("Unsafe protected operator file");
  return readFile(path);
}
const json=async(path,max=16*1024*1024)=>JSON.parse(await protectedFile(path,max));
async function appRequest(path, app) {
  const config=await json(path,65536);
  if (config.app!==app || typeof config.keyFile!=="string") throw Error("Wrong installed App authority");
  const key=createPrivateKey(await protectedFile(config.keyFile,32768,true));
  return async (url,method,signal)=>{
    // This helper has no worker-facing HTTP surface and never fetches delivery details or payloads.
    if (url.origin!=="https://api.github.com" || url.username || url.password || url.hash ||
        (method==="GET" ? url.pathname!=="/app/hook/deliveries"
          : method!=="POST" || url.search || !/^\/app\/hook\/deliveries\/[1-9][0-9]{0,19}\/attempts$/.test(url.pathname)))
      throw Error("Operation is outside the protected App delivery metadata route");
    return fetch(url,{method,redirect:"error",signal:AbortSignal.any([signal,AbortSignal.timeout(7500)]),
      headers:{accept:"application/vnd.github+json",authorization:"Bearer "+await sharedAppJwt(app,async()=>key),
        "x-github-api-version":"2026-03-10"}});
  };
}

async function journalPath(path) {
  const directory=dirname(path);
  const info=await lstat(directory);
  if (!isAbsolute(path) || await realpath(directory)!==directory ||
      !info.isDirectory() || info.uid!==process.getuid?.() || (info.mode & 0o077))
    throw Error("Replay state requires an operator-owned private directory");
  for (const name of [path,path+"-journal",path+"-wal",path+"-shm"]) {
    const entry=await lstat(name).catch(error=>{if(error.code==="ENOENT")return;throw error;});
    if (entry && (!entry.isFile() || entry.nlink!==1 || entry.uid!==info.uid || (entry.mode & 0o077)))
      throw Error("Unsafe delivery replay journal");
  }
  return path;
}

const [action,...args]=process.argv.slice(2);
process.umask(0o077);
try {
  if (action==="scan" && args.length===2) {
    const [config,input]=args, window=windowSchema.parse(await json(input,16384));
    const coverage=await scanDeliveryWindow(window,await appRequest(config,window.app));
    console.log(JSON.stringify(coverage,null,2));
    if (!coverage.complete) process.exitCode=2;
  } else if (action==="classify" && args.length===2) {
    console.log(JSON.stringify(reconcileDeliveryWindow(await json(args[0]),await json(args[1])),null,2));
  } else if (action==="replay" && args.length===5) {
    const [config,saved,router,plan,journalFile]=args;
    const coverage=completeDeliveryCoverage(await json(saved));
    const journal=new DeliveryReplayJournal(await journalPath(journalFile));
    try {
      const result=await replayDeliveryWindow({coverage,journal,router:await json(router),plan:await json(plan,16384),
        request:await appRequest(config,coverage.window.app)});
      console.log(JSON.stringify(result,null,2));
      if (result.some(item=>item.disposition==="uncertain_do_not_repeat")) process.exitCode=3;
    } finally { journal.close(); }
  } else {
    console.error("Usage: app-delivery-window.mjs scan AUTHORITY_JSON WINDOW_JSON | classify COVERAGE_JSON ROUTER_JSON | replay AUTHORITY_JSON COVERAGE_JSON ROUTER_JSON OPERATOR_PLAN_JSON PRIVATE_JOURNAL");
    process.exitCode=1;
  }
} catch {
  console.error("App delivery reconciliation halted. Check protected input, scope, freshness and coverage. No unverified replay is authorized.");
  process.exitCode=1;
}
