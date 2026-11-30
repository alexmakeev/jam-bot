import { createServer } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { privateVsemuBrowserHost, vsemuCandidateBrowserUrl } from "./runtime/vsemu-browser-binding.js";
import { verifyContinuousTaskLedger } from "./runtime/continuous-task-ledger.js";
import { confirmedVsemuArtifact, runVsemuBrowser, verifyVsemuArtifact } from "./vsemu-validation.mjs";
import { vsemuCatalogRequired } from "./profile-recipes.mjs";

const keyFor = token=>createHash("sha256").update(token).digest("hex");
const bridgeOptions={requestTimeout:45000,headersTimeout:5000,maxHeaderSize:4096};

function candidateBrowserHandler({lease,peer,authorize,render,close}) {
  const navigationUrl=vsemuCandidateBrowserUrl(lease.revision,lease.artifact.digest);
  const expected=Buffer.from("Bearer "+lease.token);
  let rendered, navigating, snapshot=false;
  return async(req,res)=>{
    const send=(status,value)=>res.writeHead(status,{"content-type":"application/json","cache-control":"no-store"}).end(JSON.stringify(value));
    try {
      const credential=Buffer.from(req.headers.authorization??"");
      if (req.socket.remoteAddress!==peer || req.method!=="POST" || credential.length!==expected.length || !timingSafeEqual(credential,expected) ||
          Date.now()>=lease.expiresAt)
        return send(403,{error:"Invalid Vsemu candidate browser lease"});
      if (req.url==="/close") {
        send(200,{closed:true});
        close();
        return;
      }
      await authorize();
      const chunks=[];
      let length=0;
      for await (const chunk of req) {
        if ((length+=chunk.length)>512) return send(413,{error:"Oversized request"});
        chunks.push(chunk);
      }
      const body=JSON.parse(Buffer.concat(chunks).toString());
      if (!body || typeof body!=="object" || Array.isArray(body)) return send(400,{error:"Invalid browser request"});
      if (req.url==="/navigate") {
        if (Object.keys(body).length!==1 || body.url!==navigationUrl) return send(403,{error:"Not the exact candidate URL"});
        navigating??=render();
        rendered=await navigating;
        if (rendered.revision!==lease.revision || rendered.artifact!==lease.artifact.digest || rendered.marker!==lease.marker ||
            (lease.catalog && (rendered.catalog?.revision!==lease.revision ||
              rendered.catalog?.tree!==lease.artifact.tree || rendered.catalog?.artifact!==lease.artifact.digest ||
              rendered.catalog?.check!=="home-family-draft-navigation")))
          throw Error("Candidate browser output differs from the approved artifact");
        await authorize();
        return send(200,{navigated:true});
      }
      if (Object.keys(body).length || !rendered) return send(409,{error:"Navigate to the exact candidate first"});
      if (req.url==="/snapshot") {
        snapshot=true;
        return send(200,rendered);
      }
      if (req.url==="/attest" && snapshot)
        return send(200,{revision:lease.revision,artifact:lease.artifact.digest,navigated:true,snapshot:true,
          ...(lease.catalog?{catalog:rendered.catalog.check}:{})});
      return send(404,{error:"Unknown candidate browser operation"});
    } catch {
      if (!res.headersSent) send(503,{error:"Scoped Vsemu browser is unavailable"});
      else res.end();
    }
  };
}

export function candidateBrowserBridge(options) {
  return createServer(bridgeOptions,candidateBrowserHandler(options));
}

async function leaseRoot(project) {
  const root=join(project.vsemuArtifactRoot,".browser-leases");
  await mkdir(root,{mode:0o700,recursive:true});
  const info=await lstat(root);
  if (!info.isDirectory() || info.uid!==process.getuid?.() || (info.mode & 0o077) || await realpath(root)!==root)
    throw Error("Unsafe Vsemu browser lease directory");
  return root;
}

function privateLink(project) {
  const {vsemuBrowserBind:bind,vsemuBrowserPeer:peer,vsemuBrowserPort:port}=project;
  if (!privateVsemuBrowserHost(bind??"") || !privateVsemuBrowserHost(peer??"") ||
      !Number.isInteger(port) || port<1024 || port>65535)
    throw Error("Installed Vsemu browser bridge is unavailable");
  return {bind,peer,port};
}

export async function issueVsemuBrowserLease({project,request}) {
  const {bind,port}=privateLink(project);
  const artifact=await confirmedVsemuArtifact(project,request.sha,request.artifact);
  const catalog=vsemuCatalogRequired(project,request.cards.map(card=>card.issue));
  const lease={revision:request.sha,artifact,token:randomBytes(32).toString("hex"),
    marker:randomBytes(32).toString("hex"),expiresAt:Date.now()+18*60_000,endpoint:"http://"+bind+":"+port+"/",
    ...(catalog?{catalog:true}:{})};
  const root=await leaseRoot(project);
  await writeFile(join(root,keyFor(lease.token)+".json"),JSON.stringify({lease,request}),{mode:0o600,flag:"wx"});
  return lease;
}

export async function serveVsemuBrowserBridge(exchange, config) {
  const publisher=config.scopedPublisher, configured=publisher?.scope;
  const project=config.projects?.[configured?.repo];
  if (configured?.repo!=="alexmakeev/vsemu-ru" || configured.repoId!==1448506403 ||
      publisher.targetBranch!=="main" || !publisher.continuous || project?.recipe!=="vsemu-vue-site-v1" ||
      !/^sha256:[a-f0-9]{64}$/.test(project.image) || Object.keys(config.projects).length!==1)
    throw Error("The private browser bridge requires the single Vsemu App project");
  const reference=publisher.appCredential.reference;
  const {server:receiver,journalPath,defaultClass,trustedReceiverUid}=publisher.continuous;
  const scope={server:receiver, app:reference.app, account:reference.account, installation:reference.installation,
    generation:reference.generation, repoId:configured.repoId, repository:configured.repo,targetBranch:"main",defaultClass};
  const {bind,peer,port}=privateLink(project);
  const root=await leaseRoot(project);
  exchange=await realpath(exchange);
  verifyContinuousTaskLedger(journalPath,scope,[],"authorize",undefined,trustedReceiverUid);
  const authorize=async request=>{
    for (const directory of ["migration-holds","revoked"]) {
      const blocked=await lstat(join(exchange,directory,scope.repository.toLowerCase())).catch(error=>{
        if(error.code==="ENOENT")return undefined;
        throw error;
      });
      if (blocked) throw Error("Repository browser access is fenced");
    }
    verifyContinuousTaskLedger(journalPath,scope,request.cards,"operation",request,trustedReceiverUid);
  };
  const sessions=new Map();
  const open=async key=>{
    const file=join(root,key+".json");
    const info=await lstat(file);
    if (!info.isFile() || info.nlink!==1 || info.uid!==process.getuid?.() || (info.mode & 0o077) || info.size>3*1024*1024)
      throw Error("Invalid trusted Vsemu browser lease file");
    const {lease,request}=JSON.parse(await readFile(file,"utf8"));
    if (keyFor(lease.token)!==key || !/^[a-f0-9]{40}$/.test(lease.revision) ||
        !/^[a-f0-9]{64}$/.test(lease.marker) || lease.expiresAt<=Date.now() ||
        request.action!=="candidate-browser" || request.sha!==lease.revision ||
        Boolean(lease.catalog)!==vsemuCatalogRequired(project,request.cards.map(card=>card.issue)) ||
        request.artifact?.digest!==lease.artifact.digest || request.artifact?.tree!==lease.artifact.tree)
      throw Error("Invalid Vsemu browser bridge scope");
    await authorize(request);
    const signal=new AbortController();
    const artifact=join(project.vsemuArtifactRoot,lease.revision);
    const render=async()=>{
      const manifest=await verifyVsemuArtifact(artifact,lease.revision,lease.artifact.tree);
      if (manifest.digest!==lease.artifact.digest) throw Error("Candidate browser artifact changed");
      return runVsemuBrowser(artifact,manifest,project.image,"jam-vsemu-browser-"+lease.marker.slice(0,20),
        {marker:lease.marker,signal:signal.signal,catalog:lease.catalog});
    };
    const close=()=>{
      signal.abort();
      sessions.delete(key);
      void rm(file,{force:true}).catch(()=>{});
    };
    const handler=candidateBrowserHandler({lease,peer,authorize:()=>authorize(request),render,close});
    return {lease,request,handler,close};
  };
  const server=createServer(bridgeOptions,async(req,res)=>{
    const token=/^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization??"")?.[1];
    if (req.socket.remoteAddress!==peer || !token) return res.writeHead(403).end();
    const key=keyFor(token);
    try {
      let pending=sessions.get(key);
      if (!pending) {
        if (sessions.size>=3) return res.writeHead(429).end();
        pending=open(key).catch(error=>{sessions.delete(key);throw error;});
        sessions.set(key,pending);
      }
      await (await pending).handler(req,res);
    } catch {
      if (!res.headersSent) res.writeHead(403).end();
      else res.end();
    }
  });
  const sweep=async()=>{
    for (const pending of sessions.values()) {
      const item=await pending.catch(()=>null);
      if (item && (item.lease.expiresAt<=Date.now() || !await authorize(item.request).then(()=>true,()=>false))) item.close();
    }
    for (const name of await readdir(root)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name) || sessions.has(name.slice(0,-5))) continue;
      const file=join(root,name);
      const fileInfo=await lstat(file).catch(()=>null);
      if (fileInfo?.isFile() && fileInfo.mtimeMs<Date.now()-19*60_000) await rm(file,{force:true});
    }
  };
  const timer=setInterval(()=>{void sweep().catch(()=>{});},5000);
  const close=()=>{
    clearInterval(timer);
    for (const pending of sessions.values()) void pending.then(item=>item.close(),()=>{});
    server.close();
    server.closeIdleConnections();
  };
  server.once("close",()=>clearInterval(timer));
  try {
    await new Promise((resolve,reject)=>{
      server.once("error",reject);
      server.listen(port,bind,resolve);
    });
  } catch (error) { close(); throw error; }
  return {server,close};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const [exchange,configuration]=process.argv.slice(2);
  if (!exchange || !configuration || process.argv.length!==4) throw Error("Usage: browser bridge EXCHANGE CONFIG");
  const file=await realpath(configuration);
  const info=await lstat(file);
  if (!info.isFile() || info.nlink!==1 || info.uid!==process.getuid?.() || (info.mode & 0o022))
    throw Error("Unsafe Vsemu browser bridge configuration");
  const bridge=await serveVsemuBrowserBridge(exchange,JSON.parse(await readFile(file,"utf8")));
  process.once("SIGINT",bridge.close);
  process.once("SIGTERM",bridge.close);
}
