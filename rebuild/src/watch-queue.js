import path from 'node:path';
import {access} from 'node:fs/promises';
import {ApplicationStore,maxDailySubmissions,dayAt,dailyQuotaReached,postingKey,prepareApplications,runApplications,standingAuthorizationMatches} from './applications.js';
import {createHistoryLookup,evaluate,identity,mergeJobs} from './core.js';
import {roleTrack} from './quality.js';

const file='posting-watch.sqlite';


export async function configureWatchQueue(home,limit) {
  if(!Number.isInteger(limit)||limit<1||limit>maxDailySubmissions)throw Error('Choose a daily allowance from 1 to 300');
  const store=new ApplicationStore(home);
  return store.lock(async()=>{
    const policy=await store.read('application-policy.json',null);
    if(!policy)throw Error('Configure your application policy first');
    if(policy.submissionMode==='automatic' || policy.standingAuthorization?.enabled)throw Error('Return to manual mode and revoke the standing grant before changing the queue allowance');
    await store.write('application-policy.json',{...policy,watchQueueEnabled:true,maxPerDay:limit});
    return {maxPerDay:limit,mode:'manual'};
  });
}
function armed(policy,config) {
  const grant=policy.standingAuthorization;
  return policy.watchQueueEnabled===true && policy.enabled===true && policy.submissionMode==='automatic' &&
    policy.automationRiskAcknowledged===true && config.enabled===true && config.autoSubmitApproved===true &&
    !!policy.applicationResumeTrack && standingAuthorizationMatches(policy,grant||{},{transport:'playwright'});
}
function attemptFor(ledger,key) {
  return ledger.find(a=>{
    if(a.status==='preflight_hold')return false;
    try{return (a.postingKey||postingKey(a.url))===key;}catch{return false;}
  });
}
function ledgerStatus(attempt){
  if(attempt.status==='submitted' && attempt.receipt?.confirmed===true)return 'confirmed';
  if(attempt.status==='submission_unknown'||attempt.status==='submitted')return 'uncertain';
  return 'held';
}
// Called within the native worker's workspace lock. Final transmission always goes through runApplications.
export async function executeWatchedJob(worker,claim) {
  const store=worker.store;
  const [policy,config,history,ledger,search]=await Promise.all([store.read('application-policy.json',{}),worker.config(),store.read('history.json',[]),store.read('application-ledger.json',[]),store.read('search.json',{})]);
  const previous=attemptFor(ledger,claim.key);
  if(previous)return ledgerStatus(previous);
  if(!armed(policy,config)||worker.paused||!await worker.canContinue())return 'waiting';
  if(dailyQuotaReached(policy,history,ledger,dayAt(new Date(),policy.timezone)))return 'daily_limit';
  const job=claim.job;
  if(roleTrack(job.title)!==policy.applicationResumeTrack || evaluate(job,search).disposition!=='match' || createHistoryLookup(history)(job))return 'held';
  const id=await store.lock(async()=>{
    const jobs=await store.read('jobs.json',[]);
    const old=jobs.find(j=>j.id===job.id || j.url===job.url);
    if(old && (!['new','saved'].includes(old.status||'new') || old.listingState==='unlisted' && Date.parse(old.unlistedAt)>=Date.parse(job.seenAt)))return null;
    // Daily discovery and the watcher can observe the same posting independently.
    if(old && old.listingState!=='unlisted' && Date.parse(old.seenAt)>=Date.parse(job.seenAt))return old.id;
    const merged=mergeJobs(jobs,[job]);
    await store.write('jobs.json',merged);
    return identity(job);
  });
  if(!id)return 'held';
  const grantId=policy.standingAuthorization.id;
  const stillArmed=async()=>{
    const [latest,c]=await Promise.all([store.read('application-policy.json',{}),worker.config()]);
    return armed(latest,c)&&latest.standingAuthorization.id===grantId&&!worker.paused&&await worker.canContinue();
  };
  if(!await stillArmed())return 'waiting';
  const adapter=await worker.browser();
  const prepared=await prepareApplications({home:worker.home,adapter,jobIds:[id],limit:1});
  const packet=prepared.packets.find(p=>p.job.id===id && !p.restartAuthorizationId && !p.batchId);
  if(!packet){
    const hold=prepared.held.find(row=>row.id===id);
    return hold?.reason==='Posting or form could not be inspected'?'transient':'held';
  }
  if(!await stillArmed()||!standingAuthorizationMatches(policy,packet,adapter))return 'waiting';
  const [result]=await runApplications({home:worker.home,adapter,packetIds:[packet.id],limit:1,shouldContinue:stillArmed});
  if(['daily_limit','budget_limit'].includes(result?.status))return result.status;
  return result?ledgerStatus(result):'held';
}

export async function openExistingWatch(home) {
  const dbFile=path.join(home,file);
  try{await access(dbFile);}catch(e){if(e.code==='ENOENT')return null;throw e;}
  const {WatchStore}=await import('./watch-store.js');
  return new WatchStore(dbFile);
}
export async function watchStatus(store) {
  const policy=await store.read('application-policy.json',{});
  const db=await openExistingWatch(store.root);
  if(!db)return {installed:false};
  try{return {installed:true,...db.summary(new Date(),policy.timezone||'UTC'),dailyLimit:policy.maxPerDay||15,
    queueConfigured:policy.watchQueueEnabled===true,mode:policy.submissionMode||'manual'};}finally{db.close();}
}
export async function drainOne(worker,db,now=Date.now()) {
  if(worker.running||worker.paused)return false;
  const [policy,config]=await Promise.all([worker.store.read('application-policy.json',{}),worker.config()]);
  if(!armed(policy,config))return false;
  const claim=db.claim(policy.applicationResumeTrack,now);
  if(!claim)return false;
  try{
    const result=await worker.cycle({watchClaim:claim,discover:false});
    const state=result?.watchResult||'waiting';
    const deferred=['daily_limit','budget_limit','waiting','transient'].includes(state);
    db.finish(claim,deferred?'waiting':state,deferred?now+(state==='transient'?15*60000:60000):0);
  }catch(error){
    db.finish(claim,'waiting',now+60000);
    throw error;
  }
  return true;
}
export function startWatchConsumer(worker) {
  let busy=false;
  const timer=setInterval(async()=>{
    if(busy||worker.running||worker.paused)return;
    busy=true;
    let db;
    try{
      const policy=await worker.store.read('application-policy.json',{});
      if(!policy.watchQueueEnabled||policy.submissionMode!=='automatic')return;
      db=await openExistingWatch(worker.home);
      if(db)await drainOne(worker,db);
    }catch(error){console.error('Watch queue:',error.code||error.name);}
    finally{db?.close();busy=false;}
  },5000);
  timer.unref();
  return timer;
}
