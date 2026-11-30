import { createHash } from "node:crypto";
import {readProjectSource} from './runtime/project-values-reader.js';
import {prepareIntegrationPr,verifyIntegrationPr,confirmIntegrationPublication} from './integration-pr.mjs';
import {fetchValidationBase,overlayRedTests,verifyCandidateScope} from './git-scope.mjs';
// Local development publisher for explicitly selected repositories. The service only exchanges Git bundles.
import {consultAll,selectedConsultants,consultantProfiles} from './consultants.mjs';
import {consultantWorkspace} from './consultant-workspace.mjs';
import {recoverValidation} from './validation-recovery.mjs';
import {vsemuSeedLimit,withReceiverExchangeOutputs} from './receiver-exchange.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {calculatorRepo,queueCalculator,reconcileCalculator,sandboxRepo,queueSandbox,reconcileSandbox} from './calculator-deployment.mjs';
import {allowsCohortRequest,developmentRecipe,developmentRecipePredecessor,projectRecipes,scopedIssueCohort,testCandidate,vsemuCatalogRequired} from './profile-recipes.mjs';
import { brokerFiles } from './runtime/broker-approval.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, readdir, realpath, lstat, rename, rm, rmdir, writeFile, mkdtemp, copyFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { tmpdir } from 'node:os';

const run = promisify(execFile);
const root = await realpath(process.argv[2]);
const configurationPath = await realpath(process.argv[3]);
const config = JSON.parse(await readFile(configurationPath, 'utf8'));
const projects = projectRecipes(config);
const ciPublisher = config.ciPublisher;
if (config.scopedPublisher && ciPublisher) throw Error('Publisher authority has two modes');
const scopedPublisher = config.scopedPublisher ?? ciPublisher;
const scopedProject = scopedPublisher && projects[scopedPublisher.scope?.repo];
const vsemuProfile = scopedProject?.recipe === 'vsemu-vue-site-v1';
const continuous = scopedPublisher?.continuous;
const otherReceiver = continuous?.trustedReceiverUid!==undefined && continuous.trustedReceiverUid!==process.getuid?.();
if (continuous !== undefined) {
  const configInfo = await lstat(configurationPath);
  if (!continuous || Object.keys(continuous).some(key=>!['server','defaultClass','journalPath','trustedReceiverUid','trustedReceiverGid'].includes(key)) ||
      (continuous.trustedReceiverUid!==undefined && (!Number.isSafeInteger(continuous.trustedReceiverUid) || continuous.trustedReceiverUid<0)) ||
      (continuous.trustedReceiverGid!==undefined && (continuous.trustedReceiverUid===undefined ||
        !Number.isInteger(continuous.trustedReceiverGid) || continuous.trustedReceiverGid<1 || continuous.trustedReceiverGid>=2**32-1)) ||
      (otherReceiver && (process.platform!=='linux' || process.getuid?.()!==0 || continuous.trustedReceiverGid===undefined)) ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(continuous.server ?? '') ||
      !['assignment','consultation','development'].includes(continuous.defaultClass) ||
      typeof continuous.journalPath !== 'string' || !isAbsolute(continuous.journalPath) ||
      configInfo.uid !== process.getuid?.() || !configInfo.isFile() || configInfo.nlink !== 1 || (configInfo.mode & 0o022) ||
      ciPublisher || scopedPublisher.targetBranch !== 'main' || !scopedPublisher.appCredential ||
      scopedProject?.controlledIssue !== undefined || scopedProject?.controlledIssueId !== undefined ||
      scopedProject?.controlledCohort !== undefined || scopedProject?.releaseProfile?.profileRef !== 'main')
    throw Error('Invalid continuous Task publisher enrollment');
  if ([continuous.journalPath,dirname(configurationPath)].some(path=>!relative(root,path).startsWith('../')))
    throw Error('Continuous Task authority must be outside the request exchange');
}
if (Object.values(projects).some(project=>project.recipe==='vsemu-vue-site-v1') && (!vsemuProfile || !continuous))
  throw Error('Vsemu validation requires its explicit continuous App publisher');
const receiverOutput = (dir,action) => otherReceiver
  ? withReceiverExchangeOutputs({root,dir,uid:continuous.trustedReceiverUid,gid:continuous.trustedReceiverGid,seedLimit:vsemuProfile?vsemuSeedLimit:undefined},action)
  : action(undefined);
const vsemuPolicy = vsemuProfile && await import('./runtime/vsemu-validation.js');
const testEnrollment = ciPublisher && await (async()=>{
  if (typeof ciPublisher.enrollmentFile !== 'string' || !ciPublisher.enrollmentFile.startsWith('/') ||
      await realpath(ciPublisher.enrollmentFile) !== ciPublisher.enrollmentFile)
    throw Error('Invalid Test publisher enrollment path');
  await regular(ciPublisher.enrollmentFile,8192);
  const {mode,uid}=await lstat(ciPublisher.enrollmentFile);
  if ((mode & 0o022) || ![0,process.getuid?.()].includes(uid))
    throw Error('Unsafe Test publisher enrollment file');
  const {card:entry,readPaths}=JSON.parse(await readFile(ciPublisher.enrollmentFile,'utf8'));
  if (!Array.isArray(readPaths) || !readPaths.length || readPaths.length>80 ||
      readPaths.some(path=>typeof path!=='string'||
        !/^(?:README\.md|(?:src|tests?|docs)\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+)$/.test(path)) ||
      new Set(readPaths.map(path=>path.toLowerCase())).size!==readPaths.length)
    throw Error('Invalid approved Test baseline read paths');
  if (scopedProject?.controlledIssue!==entry?.number||scopedProject?.controlledIssueId!==entry?.issueId||
      !/^[a-f0-9]{64}$/.test(entry?.content??'')) throw Error('Test receiver and publisher enrollment differ');
  return {...entry,readPaths};
})();
let cohort;
for (const project of Object.values(projects)) {
  const enrolled = scopedIssueCohort(project, project === scopedProject);
  if (enrolled) cohort = enrolled;
}
if (ciPublisher && (ciPublisher.appCredential || ciPublisher.scope?.repo !== 'alexmakeev/jam-bot-test' ||
  ciPublisher.scope?.repoId !== 1457276291 || ciPublisher.scope?.actorId !== 4517420 ||
  ciPublisher.scope?.installationId !== 184211961 || ciPublisher.scope?.cohort !== undefined || scopedProject?.controlledCohort !== undefined ||
  !Number.isSafeInteger(scopedProject?.controlledIssueId) || scopedProject.controlledIssueId < 1))
  throw Error('Invalid isolated Test publisher scope');
if (scopedPublisher && ((!ciPublisher && !scopedPublisher.appCredential) || Object.keys(projects).length !== 1 || !scopedProject ||
  scopedProject.releaseProfile?.repoId !== scopedPublisher.scope?.repoId ||
  (!continuous && !cohort && (!Number.isSafeInteger(scopedProject.controlledIssue) || scopedProject.controlledIssue < 1)) ||
  scopedProject.autoDeployCalculator || scopedProject.autoDeploySum ||
  Object.keys(config.profileReaders ?? {}).length))
  throw Error('Invalid scoped publisher project');
for (const project of Object.values(projects)) {
  const advisers = consultantProfiles(project.consultants);
  if (ciPublisher && project === scopedProject) {
    if (advisers.length !== 2 || new Set(advisers.map(profile=>profile.provider)).size !== 2 ||
        advisers.some(profile=>profile.macCi !== true)) throw Error('Test publisher requires both isolated Mac CI advisers');
  } else if (advisers.some(profile=>profile.macCi === true)) {
    throw Error('Mac CI advisers cannot serve another publisher profile');
  }
}
const continuousScope = continuous && {
  server: continuous.server,
  app: scopedPublisher.appCredential.reference.app, account: scopedPublisher.appCredential.reference.account,
  installation: scopedPublisher.appCredential.reference.installation, generation: scopedPublisher.appCredential.reference.generation,
  repoId: scopedPublisher.scope.repoId, repository: scopedPublisher.scope.repo, targetBranch:scopedPublisher.targetBranch,
  defaultClass: continuous.defaultClass,
};
const continuousLedger = continuous && await import('./runtime/continuous-task-ledger.js');
const verifyLedger = continuousLedger && continuousLedger.verifyContinuousTaskLedger;
const ledger = verifyLedger && ((path,scope,cards,purpose,operation)=>
  verifyLedger(path,scope,cards,purpose,operation,continuous.trustedReceiverUid));
if (ledger) ledger(continuous.journalPath,continuousScope,[],'authorize');
const scopedTransport = scopedPublisher
  ? await (await import('../ci-onboarding/publisher-transport.mjs')).openCiPublisher(scopedPublisher)
  : undefined;
const targetBranch = scopedTransport?.targetBranch ?? 'dev';
const targetRef = 'refs/heads/' + targetBranch;
const ownRepository = 'alexmakeev/jam-bot';
const ownProject = projects[ownRepository];
const transitionPath = ownProject?.ownPilotTransitionFile;
let transition;
if (transitionPath) {
  if (await realpath(transitionPath) !== transitionPath) throw Error('Invalid own pilot control path');
  const info = await lstat(transitionPath);
  if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o022) ||
      ![0, process.getuid?.()].includes(info.uid)) throw Error('Unsafe own pilot control file');
  transition = JSON.parse(await readFile(transitionPath, 'utf8'));
  const hex = /^[a-f0-9]{64}$/;
  if (transition.version !== 1 || transition.repository !== ownRepository || transition.repoId !== 1456661011 ||
      transition.installation !== 181780749 || transition.predecessor !== 2 ||
      !Number.isSafeInteger(transition.successor) || transition.successor <= 2 ||
      !Number.isSafeInteger(transition.issueId) || transition.issueId <= 0 ||
      transition.successor !== ownProject.controlledIssue ||
      developmentRecipe(ownProject, transition.successor, false)?.identity !== transition.recipeIdentity ||
      !hex.test(transition.authorization) || !hex.test(transition.proof))
    throw Error('Own pilot transition differs from the broker pin');
}
if (ownProject?.recipe === 'typescript-compiled' && ownProject.controlledIssue !== 2 && !transition)
  throw Error('A successor broker requires a committed own pilot transition');

const ownRequestAllowed = req => {
  if (!transition || req.repo !== ownRepository) return true;
  if (req.action === 'seed')
    return req.issue === transition.successor || req.scope === 'issue:' + transition.successor;
  if (req.action === 'project-profile') return req.issue === undefined || req.issue === transition.successor;
  return Array.isArray(req.cards) && req.cards.length === 1 && req.cards[0].issue === transition.successor;
};
if (process.argv[4] === 'check-own-pilot') {
  if (!transition) throw Error('Missing own pilot succession control');
  console.log(JSON.stringify(transition));
  process.exit(0);
}
const retired=Object.entries(config.retiredRepositories??{});
if(retired.some(([name,id])=>!/^[\w.-]+\/[\w.-]+$/.test(name)||!Number.isSafeInteger(id)||id<1))throw Error('Invalid retired broker scope');
const retiredRequest=req=>retired.some(([name,id])=>name.toLowerCase()===String(req.repo).toLowerCase()||req.repoId===id);
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const git = scopedTransport?.git ?? (async (cwd,args) => (await run('git',['-c','core.hooksPath=/dev/null','-c','credential.helper=','-c','credential.helper=!gh auth git-credential',...args],
  {cwd,timeout:60000,maxBuffer:2**20,env:{...process.env,GIT_TERMINAL_PROMPT:'0'}})).stdout.trimEnd());
const gh = scopedTransport?.api ?? (async path => JSON.parse((await run('gh',['api',path],{timeout:30000,maxBuffer:2**20})).stdout));
const prApi=scopedTransport?.api ?? (async(path,method='GET',body)=>{
  const output=await new Promise((resolve,reject)=>{
    const child=execFile('gh',['api',path,'--method',method,...(body?['--input','-']:[])],{timeout:30000,maxBuffer:2**20},(error,stdout)=>error?reject(error):resolve(stdout));
    child.stdin.on('error',()=>{});
    child.stdin.end(body?JSON.stringify(body):undefined);
  });
  return JSON.parse(output);
});

async function migrationBlocked(repo){
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split('/').some(part=>part==='.' || part==='..'))
    throw Error('Invalid publisher repository');
  try { await lstat(join(root,'migration-holds',repo.toLowerCase())); return true; }
  catch(error){if(error.code==='ENOENT')return false;throw error;}
}
async function requireUnheld(repo){
  if(await migrationBlocked(repo)) throw Error('Repository is held for migration');
}
async function revoked(repo){
  try{await lstat(join(root,'revoked',repo.toLowerCase()));return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}
}
async function regular(path,limit) {
  const st=await lstat(path);
  if (!st.isFile() || st.nlink!==1 || st.size>limit) throw Error('Invalid broker input file');
}
async function candidateBundle(dir,output) {
  if (output) return output.candidate();
  const path=join(dir,'candidate.bundle');
  await regular(path,32*1024*1024);
  return path;
}
async function authorizedFiles(req,recovery=false){
  if (!Array.isArray(req.cards)||req.cards.length<1||req.cards.length>15) throw Error('Invalid work cards');
  if (ledger) ledger(continuous.journalPath,continuousScope,req.cards,recovery?'recover':'operation',req);
  const allowed=new Set();
  for(const card of req.cards){
    if(!Number.isSafeInteger(card.issue)||card.issue<1)throw Error('Invalid issue');
    const controlledIssue=projects[req.repo].controlledIssue;
    if(controlledIssue!==undefined && card.issue!==controlledIssue)throw Error('Work card outside the configured own-repository pilot');
    if(card.recipeIdentity!==undefined&&developmentRecipe(projects[req.repo],card.issue,requiresLiveAcceptance({...req,cards:[card]}))?.identity!==card.recipeIdentity)
      throw Error('Trusted Development recipe differs from the approved specification contract');
    const base='repos/'+req.repo;
    const issue=await gh(base+'/issues/'+card.issue);
    const catalog=projects[req.repo].vsemuCatalogCard;
    if (catalog?.number===card.issue && issue.id!==catalog.issueId)
      throw Error('The Vsemu catalog acceptance issue identity changed');
    if (cohort && cohort.get(card.issue) !== issue.id) throw Error('Scoped cohort issue identity changed');
    if (testEnrollment && (testEnrollment.issueId !== issue.id ||
      createHash('sha256').update(JSON.stringify([issue.title, issue.body??''])).digest('hex') !== testEnrollment.content))
      throw Error('Isolated Test issue identity or content changed');
    if(transition && req.repo===ownRepository && issue.id!==transition.issueId)throw Error('Own pilot issue identity changed');
    const paths=await brokerFiles(card.issue,issue,card.approval,login=>gh(base+'/collaborators/'+encodeURIComponent(login)+'/permission'),
      continuous ? {defaultClass:continuous.defaultClass,recovery} : undefined);
    for(const path of paths) {
      if (vsemuProfile && (/^deploy\//.test(path) || ["scripts/publish.py","scripts/clear_cache.py"].includes(path)))
        throw Error("Deployment control requires a separate release operation");
      allowed.add(path);
    }
  }
  if (ledger) ledger(continuous.journalPath,continuousScope,req.cards,recovery?'recover':'operation',req);
  return allowed;
}

async function reconcileContinuousPublication(req) {
  await authorizedFiles(req,true);
  await confirmIntegrationPublication(req.repo,req.sha,prApi,{targetBranch});
  const artifact = vsemuProfile
    ? await (await import('./vsemu-validation.mjs')).confirmedVsemuArtifact(scopedProject,req.sha,req.artifact)
    : undefined;
  return {sha:req.sha,alreadyPublished:true,awaitDeployment:false,...(artifact?{artifact}:{})};
}

async function activateConfirmedVsemuDev(req) {
  if (!vsemuProfile || !scopedProject.vsemuDevRoot || targetBranch!=='main' || !sha(req.sha))
    throw Error('Vsemu Dev activation requires its dedicated installed main publisher');
  const directory=scopedProject.vsemuDevRoot;
  const artifactRoot=scopedProject.vsemuArtifactRoot;
  if (![root,artifactRoot,dirname(continuous.journalPath)].every(path=>
      relative(path,directory).startsWith('../') && relative(directory,path).startsWith('../')))
    throw Error('Vsemu Dev root must be separate from exchange, receiver state and build cache');
  const readPublished = async () => {
    await authorizedFiles(req,true);
    const batch=ledger(continuous.journalPath,continuousScope,req.cards,'activate',req);
    if (typeof batch!=='string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(batch))
      throw Error('Vsemu Dev activation requires the original integration batch');
    const receipt=join(dirname(continuous.journalPath),'integration',batch,'published.json');
    if (await realpath(receipt)!==receipt) throw Error('Unsafe Vsemu publication receipt');
    await regular(receipt,256*1024);
    const info=await lstat(receipt);
    const receiverUid=continuous.trustedReceiverUid ?? process.getuid?.();
    const parents=await Promise.all([lstat(dirname(receipt)),lstat(dirname(dirname(receipt)))]);
    if (info.uid!==receiverUid || (info.mode & 0o022) ||
        parents.some(parent=>!parent.isDirectory() || parent.uid!==receiverUid || (parent.mode & 0o022)))
      throw Error('Unsafe Vsemu publication receipt');
    const publication=JSON.parse(await readFile(receipt,'utf8'));
    if (publication.sha!==req.sha || publication.artifact?.digest!==req.artifact?.digest ||
        publication.artifact?.tree!==req.artifact?.tree)
      throw Error('Vsemu Dev activation differs from the durable publication receipt');
    await confirmIntegrationPublication(req.repo,req.sha,prApi,{targetBranch,requireCurrent:true});
    // The PR lookup may outlast a ref move. Read the pinned ref again before the local switch.
    const ref=await gh('repos/'+req.repo+'/git/ref/heads/'+targetBranch);
    if (ref.object?.sha!==req.sha) throw Error('Vsemu Dev activation requires the current confirmed main revision');
    await requireUnheld(req.repo);
    if(await revoked(req.repo))throw Error('GitHub App repository grant was revoked');
    ledger(continuous.journalPath,continuousScope,req.cards,'activate',req);
    return {...publication,batch};
  };
  const {activateVsemuDev,activateAndProveVsemuDev,requireVsemuDevLock}=await import('./vsemu-dev-activation.mjs');
  await requireVsemuDevLock(directory);
  const activation={directory,artifactRoot,devOwnerUid:scopedProject.vsemuDevOwnerUid,
    publication:{sha:req.sha,artifact:req.artifact},readPublished};
  const catalog=vsemuCatalogRequired(scopedProject,req.cards.map(card=>card.issue));
  const verifyOnly=req.action==='verify-vsemu-dev';
  if (verifyOnly && !catalog) throw Error("No Vsemu catalog verification was authorized");
  let devActivation;
  if (catalog) {
    const {proveVsemuServedDev,VsemuDevProofFailure}=await import('./vsemu-validation.mjs');
    const {batch}=await readPublished();
    try {
      devActivation=await activateAndProveVsemuDev({...activation,batch,generation:continuousScope.generation,
        capability:scopedProject.vsemuCatalogCard.capability,verifyOnly,
        prove:(folder,manifest)=>proveVsemuServedDev(folder,manifest,scopedProject.image,
          'jam-vsemu-browser-'+batch.replaceAll('-','').slice(0,20))});
    } catch (error) {
      if (error instanceof VsemuDevProofFailure)
        throw Error('Vsemu Dev verification hold: '+error.message);
      throw error;
    }
  } else {
    devActivation=await activateVsemuDev(activation);
  }
  return {sha:req.sha,artifact:req.artifact,devActivation};
}

function requiresLiveAcceptance(req){
  const project=projects[req.repo];
  return req.repo===calculatorRepo && project?.autoDeployCalculator===true &&
    Array.isArray(req.cards) && req.cards.some(card=>card.issue===project.calculatorSpecCards?.staticSvg);
}

function testRequestAllowed(req){
  return !ciPublisher || ((req.issue === undefined || req.issue === scopedProject.controlledIssue) &&
    (req.action !== 'seed' || req.scope === undefined || req.scope === 'issue:' + scopedProject.controlledIssue) &&
    (req.cards === undefined || (Array.isArray(req.cards) && req.cards.length === 1 &&
      req.cards[0]?.issue === scopedProject.controlledIssue)));
}

async function requestFrom(dir,output) {
  if (output) return output.request();
  await regular(join(dir,'request.json'),3*1024*1024);
  return JSON.parse(await readFile(join(dir,'request.json'),'utf8'));
}
async function execute(dir,output) {
  const req=await requestFrom(dir,output);
  if(retiredRequest(req))throw Error('Repository is retired on this publisher');
  if (scopedPublisher && req.repo !== scopedPublisher.scope.repo) throw Error('Request is outside the scoped publisher project');
  if(!ownRequestAllowed(req))throw Error('Request outside the committed own pilot');
  if (!allowsCohortRequest(cohort, req)) throw Error('Request is outside the scoped publisher cohort');
  if (!testRequestAllowed(req)) throw Error('Request is outside the Test work card');
  if (!/^[\w.-]+\/[\w.-]+$/.test(req.repo)) throw Error('Repository outside publisher scope');
  await requireUnheld(req.repo);
  if(await revoked(req.repo))throw Error('GitHub App repository grant was revoked');
  if(req.seedRecovery!==undefined){
    if(!vsemuProfile || !continuousLedger)throw Error('Seed recovery requires its dedicated Vsemu publisher');
    continuousLedger.verifyContinuousSeedRetry(continuous.journalPath,continuousScope,req,continuous.trustedReceiverUid);
  }
  if(req.action==='project-profile'){
    if (!Object.hasOwn(projects,req.repo) && config.profileReaders?.[req.repo] !== req.repoId) throw Error('Repository outside profile reader scope');
    if(!Number.isSafeInteger(req.repoId)||req.repoId<=0)throw Error('Missing repository identity');
    const policy=projects[req.repo]?.releaseProfile;
    if(policy && policy.repoId!==req.repoId)throw Error('Installed project identity mismatch');
    const source=await readProjectSource(req.repo,req.repoId,policy?.profileRef,gh);
    if(req.issue===undefined)return source;
    if(!Number.isSafeInteger(req.issue)||req.issue<1)throw Error('Invalid recipe subject');
    const deployed=requiresLiveAcceptance({...req,cards:[{issue:req.issue}]});
    const gate=developmentRecipe(projects[req.repo],req.issue,deployed);
    const predecessor=req.includeDevelopmentPredecessor===true
      ? developmentRecipePredecessor(projects[req.repo],req.issue,deployed)
      : undefined;
    return {...source,...(gate?{developmentRecipe:gate}:{}),...(predecessor?{developmentRecipePredecessor:predecessor}:{})};
  }
  if (!Object.hasOwn(projects,req.repo)) throw Error('Repository outside publisher scope');
  if(req.action==='publication-status'){
    if(!sha(req.sha))throw Error('Invalid publication revision');
    if (continuous) return reconcileContinuousPublication(req);
    await authorizedFiles(req);
    await confirmIntegrationPublication(req.repo,req.sha,prApi,{targetBranch});
    return {sha:req.sha,alreadyPublished:true,awaitDeployment:requiresLiveAcceptance(req)};
  }
  if (req.action==='activate-vsemu-dev' || req.action==='verify-vsemu-dev') return activateConfirmedVsemuDev(req);
  if (req.action==='candidate-browser') {
    if (!vsemuProfile || !sha(req.sha) || !/^integrator-browser:[a-f0-9-]{36}:[a-f0-9-]{36}$/.test(req.scope??''))
      throw Error('Invalid Vsemu Integrator browser request');
    await authorizedFiles(req);
    const {issueVsemuBrowserLease}=await import('./vsemu-browser-bridge.mjs');
    const candidateBrowser=await issueVsemuBrowserLease({project:scopedProject,request:req});
    return {sha:req.sha,candidateBrowser};
  }
  if(req.action==='consult'){
    if(ciPublisher && !req.workspace) throw Error('Mac CI requires a scoped consultation workspace');
    const approved=await authorizedFiles(req);
    const providers=new Map();
    let written=Promise.resolve();
    const progress=event=>{
      providers.set(event.name,event);
      const bytes=JSON.stringify({phase:req.phase,updatedAt:event.updatedAt,providers:[...providers.values()]});
      written=written.then(async()=>{
        if (output) return output.publish('progress.json',bytes);
        await writeFile(join(dir,'progress.tmp'),bytes,{mode:0o600,flag:'wx'});
        await rename(join(dir,'progress.tmp'),join(dir,'progress.json'));
      });
      return written;
    };
    let workspace;
    try{
      if(req.workspace){workspace=await consultantWorkspace(req,await candidateBundle(dir,output),git,
        testEnrollment?{baseline:testEnrollment.readPaths,approved}:undefined);}
      return await consultAll(selectedConsultants(projects[req.repo].consultants,req.only),req.phase,req.packet,undefined,progress,workspace);
    }finally{
      if(workspace){
        const logs=[];
        for(const entry of await readdir(workspace.audit)){
          const file=join(workspace.audit,entry,'reads.jsonl');
          const text=await readFile(file,'utf8').catch(error=>{if(error.code==='ENOENT')return '';throw error;});
          const identity=workspace.identities.get(entry);if(!identity)throw Error('Unregistered workspace reader');
          logs.push(JSON.stringify({reader:entry,...identity,events:text.split('\n').filter(Boolean).slice(0,2000).map(line=>JSON.parse(line))}));
        }
        try {
          const bytes=logs.join('\n')+'\n';
          if (output) await output.publish('workspace-reads.jsonl',bytes);
          else await writeFile(join(dir,'workspace-reads.jsonl'),bytes,{mode:0o600});
        } finally { await workspace.dispose(); }
      }
    }
  }
  const url='https://github.com/'+req.repo+'.git';
  const temp=await mkdtemp(join(tmpdir(),'jam-broker-'));
  try {
    await git(temp,['init','--bare','-q']);
    await git(temp,['remote','add','origin',url]);
    const remote=await git(temp,['ls-remote','origin',targetRef]);
    const targetHead=remote.split(/\s+/)[0] || '';
    if((scopedTransport || projects[req.repo].controlledIssue!==undefined) && !sha(targetHead))throw Error('Publisher requires an existing '+targetBranch+' ref');
    if (req.action==='seed') {
      if(req.seedRecovery && targetHead!==req.expected)throw Error('Recovered seed target moved from its authorized main revision');
      const source=targetHead?targetBranch:(await gh('repos/'+req.repo)).default_branch;
      await git(temp,['fetch','--no-tags','origin','refs/heads/'+source+':refs/heads/seed']);
      const seedHead=await git(temp,['rev-parse','refs/heads/seed']);
      if(req.seedRecovery && seedHead!==req.expected)throw Error('Recovered seed fetch moved from its authorized main revision');
      const bundle=join(temp,'seed.bundle');
      await git(temp,['bundle','create',bundle,'refs/heads/seed']);
      if(req.seedRecovery){
        if((await gh('repos/'+req.repo+'/git/ref/heads/'+targetBranch)).object?.sha!==req.expected)
          throw Error('Recovered seed target moved before handoff');
        await requireUnheld(req.repo);
        if(await revoked(req.repo))throw Error('GitHub App repository grant was revoked');
        continuousLedger.verifyContinuousSeedRetry(continuous.journalPath,continuousScope,req,continuous.trustedReceiverUid);
      }
      const bundleProof=output ? await output.seed(bundle) : undefined;
      if(!output)await copyFile(bundle,join(dir,'seed.bundle'),constants.COPYFILE_EXCL);
      // The exchange's legacy dev field carries the target head used as the lease.
      return {sha:seedHead,dev:targetHead,...(bundleProof?{bundle:bundleProof}:{})};
    }
    if (!['test-red','test-head','test','publish'].includes(req.action) || !sha(req.sha) || !sha(req.base) || !(req.expected===''||sha(req.expected))) throw Error('Invalid candidate');
    if (continuous && req.action==='publish' && targetHead===req.sha)
      return reconcileContinuousPublication(req);
    const files=await authorizedFiles(req);
    if(req.action==='publish' && targetHead===req.sha) {
      const pr=await prepareIntegrationPr({repo:req.repo,revision:req.sha,expected:req.expected,cards:req.cards,git:args=>git(temp,args),api:prApi,targetBranch,beforeWrite:()=>requireUnheld(req.repo)});
      await verifyIntegrationPr(req.repo,pr.number,req.sha,prApi,{targetBranch});
      return {sha:targetHead,alreadyPublished:true,awaitDeployment:requiresLiveAcceptance(req)};
    }
    await fetchValidationBase(args=>git(temp,args),req,targetHead,async()=>(await gh('repos/'+req.repo)).default_branch,targetBranch);
    const bundle=await candidateBundle(dir,output);
    await git(temp,['fetch','--no-tags',bundle,'refs/heads/export:refs/heads/candidate']);
    if(await git(temp,['rev-parse','refs/heads/candidate'])!==req.sha)throw Error('Candidate object mismatch');
    await git(temp,['merge-base','--is-ancestor',req.base,req.sha]);
    await verifyCandidateScope(args=>git(temp,args),req,files,{regularFilesOnly:Boolean(continuous)});
    const tree=join(temp,'code');await git(temp,['worktree','add','--detach',tree,req.action==='test-red'?req.base:req.sha]);
    if(req.action==='test-red')await overlayRedTests(args=>git(temp,args),args=>git(tree,args),req.sha,
      vsemuPolicy?.vsemuTestPath);
    const filesForCandidate=(await git(tree,['ls-files','-z'])).split('\0').filter(Boolean);
    const {tests,log,artifact}=await testCandidate({project:projects[req.repo],tree,files:filesForCandidate,stage:req.action,
      sha:req.sha,base:req.base,name:'jam-check-'+basename(dir),approvedIssues:req.cards.map(card=>card.issue)});
    if(req.action==='publish') {
      if (vsemuProfile && (!artifact || artifact.digest!==req.artifact?.digest || artifact.tree!==req.artifact?.tree))
        throw Error('Publication differs from the reviewed Vsemu artifact');
      const verifyWrite = async () => {
        await authorizedFiles(req);
        await requireUnheld(req.repo);
        if(await revoked(req.repo))throw Error('GitHub App repository grant was revoked');
      };
      await verifyWrite();
      if (!scopedTransport) {
        await queueCalculator(projects[req.repo],req);
        await queueSandbox(projects[req.repo],req);
      }
      if(await revoked(req.repo))throw Error('GitHub App repository grant was revoked');
      const pr=await prepareIntegrationPr({repo:req.repo,revision:req.sha,expected:req.expected,cards:req.cards,
        git:args=>git(temp,args),api:prApi,targetBranch,beforeWrite:continuous?verifyWrite:()=>requireUnheld(req.repo)});
      if (continuous) await verifyWrite();
      else await requireUnheld(req.repo);
      await git(temp,['push','--force-with-lease='+targetRef+':'+req.expected,'origin',req.sha+':'+targetRef]);
      await verifyIntegrationPr(req.repo,pr.number,req.sha,prApi,{targetBranch});
      if(!(await git(temp,['ls-remote','origin',targetRef])).startsWith(req.sha+'\t'))throw Error('Publication requires reconciliation');
    }
    const report=log.length<=32000?log:log.slice(0,4000)+'\n[Middle omitted; full report retained by the host]\n'+log.slice(-28000);
    return {sha:req.sha,tests,log:report,...(artifact?{artifact}:{}),awaitDeployment:req.action==='publish' && requiresLiveAcceptance(req)};
  } finally {await rm(temp,{recursive:true,force:true});}
}
async function reply(dir,output) {
  let answer;
  try{answer={ok:true,value:await execute(dir,output)};}catch(e){answer={ok:false,error:String(e.message).slice(-10000)};}
  const bytes=JSON.stringify(answer);
  if (output) return output.reply(bytes);
  await writeFile(join(dir,'answer.tmp'),bytes,{mode:0o600,flag:'wx'});
  await rename(join(dir,'answer.tmp'),join(dir,'answer.json'));
}

// A service restart may occur after claim or after writing the result but before renaming it.
// This path observes existing evidence without issuing another consultation or push.
async function recoverClaim(dir,id,output){
  if(await lstat(join(dir,'answer.json')).catch(()=>null))return;
  const req=await requestFrom(dir,output).catch(error=>{if(error.code!=='ENOENT')throw error;});
  if(!req)return;
  if(req.brokerRequestId!==id)return;
  if (retiredRequest(req) || (scopedPublisher && req.repo !== scopedPublisher.scope.repo) ||
      !ownRequestAllowed(req) || !allowsCohortRequest(cohort, req) || !testRequestAllowed(req)) return storeUncertain(dir,output);
  const staged=join(dir,'answer.tmp');
  const pending=await (output ? output.readClaim() : readFile(staged,'utf8')).catch(e=>{if(e.code!=='ENOENT')throw e;});

  if (req.action==='activate-vsemu-dev' || req.action==='verify-vsemu-dev') {
    // This has only an idempotent local activation effect. The normal execution path still rechecks every gate.
    if (output) await output.discardClaim();
    else await rm(staged,{force:true});
    await reply(dir,output);
    return;
  }
  if (continuous && req.action==='publish' && Object.hasOwn(projects,req.repo) && sha(req.sha)) {
    const value=await reconcileContinuousPublication(req).catch(()=>null);
    if(!value)return storeUncertain(dir,output);
    const bytes=JSON.stringify({ok:true,value});
    if (output) return output.publish('answer.json',bytes);
    const reconciled=join(dir,'reconciled.tmp');
    await writeFile(reconciled,bytes,{mode:0o600,flag:'wx'});
    await rename(reconciled,join(dir,'answer.json'));
    return;
  }
  if(pending){
    try{const result=JSON.parse(pending);if(typeof result.ok!=='boolean')throw Error('Incomplete answer');}
    catch{return storeUncertain(dir,output);}
    if (output) return output.publish('answer.json',pending);
    await rename(staged,join(dir,'answer.json'));return;
  }
  if(['test-red','test-head','test'].includes(req.action)&&Object.hasOwn(projects,req.repo)){
    try{
      await recoverValidation(dir,id,{
        inspect:async name=>{
          try{const {stdout}=await run('docker',['inspect',name],{timeout:10000,maxBuffer:65536});const [value]=JSON.parse(stdout);return {running:value.State.Running,owner:value.Config.Labels?.['jam-bot.validation']};}
          catch(error){if(/No such (?:object|container)/i.test(String(error.stderr??'')))return null;throw error;}
        },
        stop:name=>run('docker',['rm','-f',name],{timeout:10000}),replay:()=>reply(dir,output)
      });return;
    }catch(error){if(/ownership|budget exhausted/.test(error.message))return storeUncertain(dir,output);throw error;}
  }
  if(req.action==='publish' && Object.hasOwn(projects,req.repo) && sha(req.sha)){
    if (cohort || ciPublisher) await authorizedFiles(req);
    const current=await gh('repos/'+req.repo+'/git/ref/heads/'+targetBranch);
    if(current.object?.sha===req.sha){
      const prs=await gh('repos/'+req.repo+'/pulls?state=closed&base='+targetBranch+'&head='+encodeURIComponent(req.repo.split('/')[0]+':jam/integration-'+req.sha));
      if(prs.length!==1)return storeUncertain(dir,output);
      await verifyIntegrationPr(req.repo,prs[0].number,req.sha,prApi,{targetBranch});
      const bytes=JSON.stringify({ok:true,value:{sha:req.sha,alreadyPublished:true,awaitDeployment:requiresLiveAcceptance(req)}});
      if (output) return output.publish('answer.json',bytes);
      await writeFile(staged,bytes,{mode:0o600,flag:'wx'});
      await rename(staged,join(dir,'answer.json'));return;
    }
  }
  await storeUncertain(dir,output);
}
async function storeUncertain(dir,output){
  const bytes=JSON.stringify({ok:false,uncertain:true,error:'Host restarted after claiming the request and has no confirmed result.'});
  if (output) return output.publish('answer.json',bytes);
  const file=join(dir,'uncertain.tmp');
  await writeFile(file,bytes,{mode:0o600});
  await rename(file,join(dir,'answer.json'));
}

await mkdir(root,{recursive:true});
const owner = ownProject?.recipe === 'typescript-compiled' ? join(root,'.own-pilot-owner') : undefined;
if (owner) await mkdir(owner,{mode:0o700});
try {
const consultations=new Set(),running=new Set();
do {
  for(const id of await readdir(root)){
    if(!/^[a-f0-9-]{36}$/.test(id))continue;
    const dir=join(root,id);
    if(await realpath(dir).catch(()=>null)!==dir)continue;
    const pending=join(dir,'request.ready');
    let consult=false;
    try{
      await regular(pending,3*1024*1024);
      consult=JSON.parse(await readFile(pending,'utf8')).action==='consult';
    }catch(error){if(error.code==='ENOENT'){
      if(!running.has(id))await receiverOutput(dir,output=>recoverClaim(dir,id,output)).catch(error=>console.error('Cannot reconcile publisher request',id,error.code??error.name));
      continue;
    }throw error;}
    if(consult && consultations.size>=4)continue;
    try{await rename(pending,join(dir,'request.json'));}catch{continue;}
    if(consult){
      running.add(id);
      const active=receiverOutput(dir,output=>reply(dir,output)).catch(()=>console.error('Could not store consultation reply')).finally(()=>{running.delete(id);consultations.delete(active);});
      consultations.add(active);
    }else await receiverOutput(dir,output=>reply(dir,output));
  }
  if(!scopedTransport&&!retiredRequest({repo:calculatorRepo})&&!await revoked(calculatorRepo)&&!await migrationBlocked(calculatorRepo))await reconcileCalculator(projects[calculatorRepo],{exchange:root});
  if(!scopedTransport&&!retiredRequest({repo:sandboxRepo})&&!await revoked(sandboxRepo)&&!await migrationBlocked(sandboxRepo))await reconcileSandbox(projects[sandboxRepo],{exchange:root});
  if(consultations.size)await Promise.race([...consultations,delay(1000)]);
}while(consultations.size);
} finally {
  if (owner) await rmdir(owner);
}
