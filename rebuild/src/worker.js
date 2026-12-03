import {executeWatchedJob} from './watch-queue.js';
import {open,unlink,mkdir} from 'node:fs/promises';
import path from 'node:path';
import {ApplicationStore,prepareApplications,runApplications,reconcileApplications,postingKey,samePosting,authorizationMatches,standingAuthorizationMatches,supportedPosting,meetsContributorRule,continueApplicationVerification} from './applications.js';
import {canonical,createHistoryLookup,evaluate,historyMatch,reapplicationHistory} from './core.js';
import {reviewWithEvidence} from './evidence-review.js';
import {loadEvidence,roleTrack,selectTrackResume,tracks} from './quality.js';
import {scanBoards} from './discovery.js';
import {inspectShortlistPosting} from './shortlist.js';
import {campaignProgress} from './campaign.js';
import {readGreenhouseInbox} from './greenhouse-inbox.js';
import {checkRunQuestions} from './manual-greenhouse-questions.js';
import {prepareQualityPackets} from './packets.js';

export const workerDefaults={enabled:false,intervalMinutes:30,maxInspections:15,headless:false,channel:'chrome',autoSubmitApproved:true};
function keyFor(url) {
 try { return postingKey(url); } catch { return null; }
}

// Rank before spending a browser inspection. The application engine rechecks every gate.
async function rankApplicationJobs({store,jobs,search,history,ledger,pending,jobIds,ready,recheckIds,seen,policy,limit,fetcher,shouldStop}) {
 const boundTrack=policy.applicationResumeTrack,grant=policy.standingAuthorization;
 const [exceptions,reviews,evidence,resumes] = await Promise.all([
  store.read('reapplication-reviews.json',[]),store.read('quality-reviews.json',{}),loadEvidence(store.root),
  Promise.all((boundTrack?[boundTrack]:tracks).map(track=>selectTrackResume(store.root,track))),
 ]);
 let approvedHash;
 if(boundTrack){
  // Named-track grants pin the registered variant directly; the legacy default PDF can be unrelated.
  approvedHash=policy.authorizationMode==='search-rules'
   ? grant?.enabled && grant.resumeTrack===boundTrack && grant.resumeSha256 : resumes[0].sha256;
 }else{
  const approvalFile=path.relative(store.root,path.resolve(store.root,policy.resumeApprovalPath||'resume-approval.json'));
  const approval=await store.read(approvalFile,{});
  if(approval.approved)approvedHash=approval.sha256;
 }
 const exact = new Map(resumes.filter(resume=>resume.status==='approved' && resume.sha256===approvedHash).map(resume=>[resume.track,resume]));
 if(boundTrack && !exact.size)throw Error('The selected résumé or standing authorization has changed. Review the exact track PDF before starting another run.');
 const selectedIds = jobIds && new Set(jobIds), blockedIds = new Set(), blocked = new Set();
 for(const packet of pending)blocked.add(keyFor(packet.job.url));
 for(const a of ledger){
  if(a.status==='preflight_hold')continue;
  blockedIds.add(a.jobId);blocked.add(a.postingKey);blocked.add(keyFor(a.url));
 }
 for(const job of jobs)if(!['new','saved'].includes(job.status||'new'))blocked.add(keyFor(job.url));
 const historyFor = createHistoryLookup(history);
 const historicalPostings = new Set(history.flatMap(row=>[row.postingKey,keyFor(row.posting||row.url)]).filter(Boolean));
 const reviewUrls = new Set(exceptions.map(r=>{try{return canonical(r.posting);}catch{return null;}}));
 const now = new Date(), ranked = [];
 const reusableTracks = new Set(Object.values(reviews).map(r => r?.track).filter(Boolean));
 for(const job of jobs){
  if(job.listingState==='unlisted'||!supportedPosting(job.url)||selectedIds&&!selectedIds.has(job.id)||blockedIds.has(job.id))continue;
  const track=roleTrack(job.title),key=postingKey(job.url);
  if((boundTrack && track!==boundTrack)||blocked.has(key))continue;
  if(historyFor(job)||historicalPostings.has(key)){
   if(!reviewUrls.has(canonical(job.url)))continue;
   const remaining=reapplicationHistory(job,history,exceptions);
   if(historyMatch(job,remaining)||remaining.some(row=>row.postingKey===key||keyFor(row.posting||row.url)===key))continue;
  }
  const urgent=ready.has(job.id)||recheckIds.has(job.id);
  const last=Math.max(Date.parse(seen[job.id])||0,Date.parse(seen[key])||0);
  const ic=meetsContributorRule(job,policy,now),review=reviews[job.id];
  const changed=Date.parse(review?.reviewedAt)>last || (ic && policy.individualContributorReviews?.some(r=>r.jobId===job.id && Date.parse(r.reviewedAt)>last));
  if(!selectedIds && !urgent && !changed && now-last<86400000)continue;
  const fit=evaluate(job,search);
  if(fit.reasons.some(r=>!['Annual USD base compensation needs verification','Location needs review'].includes(r)))continue;
  const match=fit.disposition==='match',resume=exact.get(track);
  // An IC with missing specialization cannot proceed, but a matching posting must reach the review inbox.
  if(!ic&&!match&&!boundTrack)continue;
  const fitReview=resume && (review || reusableTracks.has(track)) ? reviewWithEvidence(job,evidence,resume,reviews,now) : null;
  const preferenceKnown=boundTrack===track && grant?.enabled && fitReview?.handsOnPreference;
  ranked.push({job,key,urgent,ready:!!(fitReview?.assessment.ready&&(ic||preferenceKnown)),exact:!!resume,match,last,score:fit.score+(/\bremote\b/i.test(job.location)?5:0)});
 }
 ranked.sort((a,b)=>Number(b.urgent)-Number(a.urgent)||Number(b.ready)-Number(a.ready)||
  Number(b.exact)-Number(a.exact)||Number(b.match)-Number(a.match)||a.last-b.last||b.score-a.score);
 const candidates=[], researched=[];
 for(const row of ranked){
  if(shouldStop())break;
  if(blocked.has(row.key))continue;
  blocked.add(row.key);
  if(boundTrack && !row.match){
   // Public reads contain no applicant data. Rotate unresolved listings on subsequent runs.
   if(researched.length>=limit)continue;
   const {job}=row;
   researched.push(job);
   let live;
   try{live=await inspectShortlistPosting(job,fetcher,search);}catch{continue;}
   if(!live || !samePosting(live.posting,job.url) || String(live.title).trim().toLowerCase()!==job.title.trim().toLowerCase())continue;
   if(evaluate({...job,location:live.location,compensation:live.compensation},search).disposition!=='match')continue;
  }
  candidates.push(row.job);
  if(candidates.length===limit)break;
 }
 return {candidates,researched};
}

export class MosaicWorker {
 constructor({home,adapterFactory,fetcher=fetch}={}){
  this.home=home;this.store=new ApplicationStore(home);this.fetcher=fetcher;
  this.adapterFactory=adapterFactory|| (async config=>{const {PlaywrightApplicationAdapter}=await import('./playwright-adapter.js');return PlaywrightApplicationAdapter.launch({home,...config});});
  this.adapter=null;this.timer=null;this.running=false;this.paused=false;this.pauseRevision=0;this.status={state:'stopped',transport:'playwright',lastRun:null,error:null};
 }
 async config(){const c={...workerDefaults,...await this.store.read('worker.json',{})};if(!Number.isFinite(c.intervalMinutes)||c.intervalMinutes<1||c.intervalMinutes>1440||!Number.isInteger(c.maxInspections)||c.maxInspections<1||c.maxInspections>30||!['chrome','chromium'].includes(c.channel))throw Error('Invalid worker configuration');return c;}
 async browser(){if(!this.adapter){if(!this.adapterPromise)this.adapterPromise=this.config().then(c=>this.adapterFactory(c));try{this.adapter=await this.adapterPromise;}finally{this.adapterPromise=null;}}return this.adapter;}
 async persist(){await this.store.write('worker-state.json',this.status);}
 async canContinue(){this.status.campaign=await campaignProgress({home:this.home});return !this.paused&&!this.status.campaign.complete&&!this.status.campaign.expired;}
 async stopAtTarget(){
  this.status.campaign=await campaignProgress({home:this.home});
  if(!this.status.campaign.complete&&!this.status.campaign.expired)return false;
  await this.pause();
  this.status.state=this.status.campaign.complete?'complete':'paused';
  this.status.stage=this.status.campaign.complete?'campaign target reached':'campaign ended';
  return true;
 }
 async start(){
  const config=await this.config();
  this.paused=false;await this.store.write('worker.json',{...config,enabled:true});
  const scheduled=async()=>{
   const policy=await this.store.read('application-policy.json',{});
   if(policy.watchQueueEnabled && policy.submissionMode==='automatic'){
    if(!this.running){this.status.state='idle';this.status.stage='waiting for eligible postings';await this.persist();}
    return this.status;
   }
   return this.cycle();
  };
  clearInterval(this.timer);
  this.timer=setInterval(()=>scheduled().catch(()=>{}),config.intervalMinutes*60000);this.timer.unref();
  this.status.state='idle';await this.persist();return scheduled();
 }
 async pause(){this.pauseRevision++;this.paused=true;clearInterval(this.timer);this.timer=null;await this.store.write('worker.json',{...await this.config(),enabled:false});this.status.pauseRequested=this.running;this.status.state=this.running?'pausing':'paused';await this.persist();return this.status;}
 async stop(){await this.pause();if(this.running)throw Error('Worker is finishing its current operation; browser preserved');if(this.adapter)await this.adapter.close();this.adapter=null;}
 async discover(){
  this.status.discovery=await scanBoards({
   store:this.store,fetcher:this.fetcher,shouldStop:()=>this.paused,
   onProgress:progress=>{this.status.boardProgress=progress;},
  });
  await this.persist();
  if(this.status.discovery.status==='failed')throw Error('All employer sources failed; saved jobs preserved');
 }
 // Saving an answer requests one scoped run. Nothing here enables a scheduler or changes policy.
 async continueInbox(affectedJobIds){
  if(this.running || this.inboxDraining){
   this.inboxWakeRequested=true;
   if(!affectedJobIds)this.wakeAllInbox=true;
   else for(const id of affectedJobIds)(this.wakeJobIds??=new Set()).add(id);
   return {status:'queued',jobIds:[]};
  }
  this.inboxDraining=true;
  try{
   const policy=await this.store.read('application-policy.json',{});
   if(!policy.enabled || policy.submissionMode!=='automatic' || policy.automationRiskAcknowledged!==true)return {status:'manual',jobIds:[]};
   const last=await this.store.read('worker-state.json',{});
   if(this.paused || ['paused','pausing','complete'].includes(last.state))return {status:'paused',jobIds:[]};
   const config=await this.config();
   const inbox=await readGreenhouseInbox(this.store);
   const [plan,ledger,approvals]=await Promise.all([this.store.read('application-plan.json',{packets:[]}),this.store.read('application-ledger.json',[]),this.store.read('application-approvals.json',[])]);
   // A restart can occur after the immutable packet is saved but before its authorized run.
   const now=new Date();
   const pending=plan.packets.filter(p=>p.inboxAnswerSha256 && !p.restartAuthorizationId &&
    !ledger.some(a=>a.jobId===p.job.id || a.packetDigest===p.digest) && config.autoSubmitApproved &&
    (standingAuthorizationMatches(policy,p,{transport:'playwright'}) || approvals.some(a=>authorizationMatches(a,p,now))));
   const requested=affectedJobIds&&new Set(affectedJobIds);
   const jobIds=[...new Set([...inbox.readyJobIds,...pending.map(p=>p.job.id)])].filter(id=>!requested||requested.has(id));
   if(!jobIds.length)return {status:'empty',jobIds:[]};
   const batchSize=Math.min(config.maxInspections,policy.maxPerDay);
   if(!Number.isInteger(batchSize)||batchSize<1)throw Error('Invalid inbox worker batch size');
   for(let offset=0;offset<jobIds.length;offset+=batchSize){
    if(this.paused || this.status.state==='complete')break;
    if(this.running)return this.continueInbox(jobIds.slice(offset));
    await this.cycle({discover:false,inboxOnly:true,jobIds:jobIds.slice(offset,offset+batchSize)});
   }
   return {status:'continued',jobIds};
  }finally{
   this.inboxDraining=false;
   this.wakeQueuedInbox();
  }
 }
 wakeQueuedInbox(){
  if(!this.inboxWakeRequested || this.inboxDraining || this.running)return;
  this.inboxWakeRequested=false;
  const selected=this.wakeAllInbox ? undefined : [...this.wakeJobIds||[]];
  this.wakeAllInbox=false;
  this.wakeJobIds=new Set();
  setImmediate(()=>this.continueInbox(selected).catch(error=>{
   this.status.error=String(error.message).slice(0,300);
   this.persist().catch(()=>{});
  }));
 }
 // A click is acknowledged once this process owns the workspace and has published its run state.
 // The cycle outlives the HTTP request. Later failures remain visible through worker status.
 runOnce({jobIds,submissionMode}={}){
  const started=Promise.withResolvers();
  this.cycle({jobIds,expectedMode:submissionMode,onStarted:started.resolve}).catch(started.reject);
  return started.promise;
 }
 async cycle({discover=true,prepare=true,submit=true,jobIds,inboxOnly=false,expectedMode,onStarted,watchClaim}={}){
  if(this.running)throw Error('Worker already running');
  const pauseRevision=this.pauseRevision;
  this.running=true;
  const lock=path.join(this.home,'worker-run.lock');let handle;
  try{handle=await open(lock,'wx',0o600);}catch(e){this.running=false;if(e.code==='EEXIST')throw Error('Another worker owns this workspace; inspect its state before recovery');throw e;}
  let started=false,clickMode;
  try{
   const config=await this.config();
   if(onStarted){
    const policy=await this.store.read('application-policy.json',{});
    clickMode=policy.submissionMode==='automatic'?'automatic':'manual';
    if(expectedMode && clickMode!==expectedMode)throw Error('Submission mode changed. Refresh the dashboard before starting another run.');
    if(this.pauseRevision===pauseRevision)this.paused=false;
   }
   const startedAt=new Date().toISOString();
   await handle.writeFile(JSON.stringify({pid:process.pid,startedAt}));
   this.status={state:'running',transport:'playwright',stage:'starting',error:null,lastRun:this.status.lastRun,startedAt};
   started=true;await this.persist();onStarted?.({startedAt,submissionMode:clickMode});
   // Campaign targets stop automated application work. A manual Run only reads boards
   // and prepares local materials, so a completed submission campaign does not stop it.
   if(clickMode!=='manual' && await this.stopAtTarget())return this.status;
   if(watchClaim){
    this.status.stage='processing newly detected posting';
    this.status.watchResult=await executeWatchedJob(this,watchClaim);
    this.status.lastRun=new Date().toISOString();this.status.state='idle';this.status.stage='waiting for eligible postings';
    return this.status;
   }
   const notion=await this.store.read('notion-connection.json',{});
   if(!inboxOnly&&notion.enabled&&!this.paused){this.status.stage='Notion sync';await this.persist();const {syncNotion}=await import('./notion-sync.js');this.status.notion=await syncNotion({home:this.home,fetcher:this.fetcher});}
   if(discover&&!this.paused){this.status.stage='discovery';await this.persist();await this.discover();}
   if(this.paused){this.status.state='paused';this.status.stage='paused before application work';return this.status;}
   const executionPolicy=await this.store.read('application-policy.json',{});
   if(inboxOnly && (!executionPolicy.enabled || executionPolicy.submissionMode!=='automatic' || executionPolicy.automationRiskAcknowledged!==true)){this.status.state='idle';return this.status;}
   const mode=executionPolicy.submissionMode==='automatic'?'automatic':'manual';
   if(clickMode && clickMode!==mode)throw Error('Submission mode changed during the run. Refresh the dashboard and run again.');
   if(mode==='manual'){
    this.status.stage='preparing local evidence packets';this.status.submissionMode='manual';await this.persist();
    const result=prepare?await prepareQualityPackets({home:this.home,jobIds,limit:config.maxInspections,matchesOnly:clickMode==='manual'}):await this.store.read('quality-packets.json',{packets:[]});
    const ready=result.packets.filter(p=>p.quality.ready).length;
    this.status.qualityPackets={count:result.packets.length,ready};
    this.status.plan={prepared:ready,held:result.packets.filter(p=>!p.quality.ready).map(p=>({id:p.job.id,company:p.job.company,title:p.job.title,reason:p.quality.reasons.join('; ')}))};
    if(clickMode==='manual' && prepare && !this.paused){
     this.status.stage='checking public Greenhouse questions';await this.persist();
     this.status.inboxChecks=await checkRunQuestions({store:this.store,packets:result.packets,fetcher:this.fetcher,shouldStop:()=>this.paused});
    }
    this.status.state=this.paused?'paused':'idle';this.status.stage=this.paused?'paused':'finished';
    this.status.lastRun=new Date().toISOString();return this.status;
   }
   if(executionPolicy.automationRiskAcknowledged!==true)throw Error('Automatic browser submission requires explicit acknowledgement that automation is detectable');
   const adapter=await this.browser();
   this.status.stage='reconciliation';await this.persist();
   // Never fill or re-submit unknown attempts. The adapter uses preserved pages.
   this.status.reconciled=await reconcileApplications({home:this.home,adapter});
   let plan=await this.store.read('application-plan.json',{packets:[],held:[]});
   let ledger=await this.store.read('application-ledger.json',[]);
   const now=new Date(),approvals=await this.store.read('application-approvals.json',[]),policy=await this.store.read('application-policy.json',{});
   const selectedJobs=jobIds && new Set(jobIds);
   const inScope=packet=>!selectedJobs || selectedJobs.has(packet.job.id);
   const authorized=plan.packets.filter(p=>inScope(p)&&Date.parse(p.expiresAt)>now.getTime()&&!ledger.some(a=>a.packetDigest===p.digest)&&(standingAuthorizationMatches(policy,p,adapter)||approvals.some(a=>authorizationMatches(a,p,now))));
   const recheckIds=new Set();
   if(submit&&config.autoSubmitApproved&&authorized.length&&!this.paused){
    this.status.stage='approved applications';await this.persist();
    // One packet at a time permits Pause between applications. Engine writes
    // durable submission_unknown BEFORE its only final submission click.
    for(const packet of authorized){
     if(!await this.canContinue())break;
     const result=await runApplications({home:this.home,adapter,packetIds:[packet.id],shouldContinue:()=>this.canContinue()});
     if(result.some(r=>r.status==='posting_or_form_changed')&&!packet.restartAuthorizationId){
      // This check happens before a draft or submit. Re-inspect the posting, preserving other approvals.
      recheckIds.add(packet.job.id);
     }
    }
   }
   if(await this.stopAtTarget())return this.status;
   ledger=await this.store.read('application-ledger.json',[]);
   const pending=plan.packets.filter(p=>!recheckIds.has(p.job.id)&&Date.parse(p.expiresAt)>Date.now()&&!ledger.some(a=>a.packetDigest===p.digest));
   if(prepare&&!this.paused){
    this.status.stage='preparing applications';await this.persist();
    const [jobs,search,history,seen]=await Promise.all([this.store.read('jobs.json',[]),this.store.read('search.json',{}),this.store.read('history.json',[]),this.store.read('worker-inspected.json',{})]);
    const inbox=await readGreenhouseInbox(this.store);
    const {candidates,researched}=await rankApplicationJobs({store:this.store,jobs,search,history,ledger,pending,jobIds,
     ready:new Set(inbox.readyJobIds),recheckIds,seen,policy,limit:Math.min(config.maxInspections,policy.maxPerDay),
     fetcher:this.fetcher,shouldStop:()=>this.paused});
    const at=new Date().toISOString();
    if(researched.length){
     for(const job of researched){seen[job.id]=at;seen[postingKey(job.url)]=at;}
     await this.store.write('worker-inspected.json',seen);
     const selected=new Set(candidates.map(job=>job.id));
     this.status.publicPostingChecks={checked:researched.length,passed:researched.filter(job=>selected.has(job.id)).length};
    }
    if(candidates.length && !this.paused){
     plan=await prepareApplications({home:this.home,adapter,jobIds:candidates.map(j=>j.id)});
     for(const job of candidates){seen[job.id]=at;seen[postingKey(job.url)]=at;}
     await this.store.write('worker-inspected.json',seen);
     const journal=await this.store.read('application-preflight-history.json',[]);journal.push({at:new Date().toISOString(),held:plan.held,prepared:plan.packets.map(p=>({id:p.id,company:p.job.company,title:p.job.title}))});await this.store.write('application-preflight-history.json',journal);
     if(submit&&config.autoSubmitApproved&&!this.paused){
      for(const packet of plan.packets.filter(inScope)){
       if(!await this.canContinue())break;
       if(standingAuthorizationMatches(await this.store.read('application-policy.json',{}),packet,adapter))await runApplications({home:this.home,adapter,packetIds:[packet.id],shouldContinue:()=>this.canContinue()});
      }
     }
    }
   }
   plan=await this.store.read('application-plan.json',{packets:[],held:[]});
   ledger=await this.store.read('application-ledger.json',[]);this.status.authorizationMode=policy.authorizationMode||'per-posting-packet';
   if(await this.stopAtTarget())return this.status;
   this.status.plan={prepared:plan.packets.filter(p=>!ledger.some(a=>a.packetDigest===p.digest)&&Date.parse(p.expiresAt)>Date.now()).length,held:plan.held};
   this.status.lastRun=new Date().toISOString();this.status.state=this.paused?'paused':'idle';this.status.stage='finished';return this.status;
  }catch(e){if(started){this.status.state='error';this.status.error=String(e.message).slice(0,300);}throw e;}
  finally{
   try{if(started)await this.persist();}
   finally{try{await handle.close();await unlink(lock);}finally{this.running=false;this.wakeQueuedInbox();}}
  }
 }
 async resume(attemptId){
  if(this.running)throw Error('Worker already running');
  const lock=path.join(this.home,'worker-run.lock');let handle;try{handle=await open(lock,'wx',0o600);}catch(e){if(e.code==='EEXIST')throw Error('Another worker owns this workspace');throw e;}
  this.running=true;this.paused=false;this.status.state='running';this.status.stage='continuing reviewed draft';this.status.error=null;await this.persist();
  try{await handle.writeFile(JSON.stringify({pid:process.pid,startedAt:new Date().toISOString()}));await handle.close();if((await this.store.read('application-policy.json',{})).submissionMode!=='automatic'){this.status.state='paused';this.status.stage='manual final submission';return [{status:'review_only'}];}if(await this.stopAtTarget())return [];const adapter=await this.browser();const result=await runApplications({home:this.home,adapter,resumeAttemptId:attemptId,shouldContinue:()=>this.canContinue()});this.status.lastRun=new Date().toISOString();if(!await this.stopAtTarget()){this.status.state=this.paused?'paused':'idle';this.status.stage='finished';}return result;}catch(e){this.status.state='error';this.status.error=String(e.message).slice(0,300);throw e;}finally{try{await this.persist();await unlink(lock);}finally{this.running=false;this.wakeQueuedInbox();}}
 }
 async review(attemptId){
  if(this.running)throw Error('Wait for the current worker operation');
  const attempt=(await this.store.read('application-ledger.json',[])).find(a=>a.id===attemptId);
  if(!attempt||!['held','submission_unknown'].includes(attempt.status))throw Error('Choose a held or uncertain attempt');
  const adapter=await this.browser(),page=adapter.preservedPage?.(attempt);
  if(!page)throw Error('Preserved browser page unavailable; no new form was opened');
  await page.bringToFront();
  const directory=path.join(this.home,'receipts');await mkdir(directory,{recursive:true,mode:0o700});
  const screenshot=path.join(directory,attempt.id+'-held.png');
  const verificationInputs=page.locator('input[autocomplete="one-time-code"],input[maxlength="1"],input[id*="security" i],input[id*="otp" i],input[name*="verification" i],input[name*="token" i]');
  await page.screenshot({path:screenshot,fullPage:true,mask:[verificationInputs]});
  const review=await page.evaluate(()=>({visibility:document.visibilityState,focused:document.hasFocus(),visibleOptions:[...document.querySelectorAll('[role="option"]')].filter(e=>e.getClientRects().length).map(e=>e.textContent.trim()),fields:[...document.querySelectorAll('input:not([type="hidden"]):not([type="password"]),select,textarea')].filter(e=>e.getClientRects().length).map(e=>({id:e.id,label:[...(e.labels||[])].map(l=>l.textContent.trim()).join(' '),required:e.required||e.getAttribute('aria-required')==='true',value:e.type==='file'?'':e.autocomplete==='one-time-code'||e.maxLength===1||/verification|security.?code|one.?time|\botp\b|password|api.?key|token/i.test(e.id+' '+e.name+' '+e.getAttribute('aria-label'))?'[verification value withheld]':e.value||e.closest('[class*="select__control"]')?.querySelector('[class*="single-value"], [class*="singleValue"]')?.textContent||''})),alerts:[...document.querySelectorAll('[role="alert"]')].filter(e=>e.getClientRects().length).map(e=>e.innerText.slice(0,300)),captchaFrames:[...document.querySelectorAll('iframe')].filter(e=>/captcha|challenge/i.test(e.title)).map(e=>({title:e.title,visibility:getComputedStyle(e).visibility,rect:{x:e.getBoundingClientRect().x,y:e.getBoundingClientRect().y,width:e.getBoundingClientRect().width,height:e.getBoundingClientRect().height},parentVisibility:getComputedStyle(e.parentElement).visibility,parentDisplay:getComputedStyle(e.parentElement).display}))}));
  await this.store.write('worker-held-review.json',{attemptId,screenshot,...review});return {attemptId,screenshot,...review};
 }
 async verifyEmail(data){
  if(this.running)throw Error('Wait for the current worker operation');
  if(!this.adapter)throw Error('Original verification browser unavailable; no new form was opened');
  const lock=path.join(this.home,'worker-run.lock'),handle=await open(lock,'wx',0o600);await handle.writeFile(JSON.stringify({pid:process.pid,operation:'existing email verification',at:new Date().toISOString()}));await handle.close();
  this.running=true;this.status.state='verifying';this.status.stage='completing existing email verification';await this.persist();
  try{return await continueApplicationVerification({...data,home:this.home,adapter:this.adapter});}
  finally{this.status.state=this.paused?'paused':'idle';this.status.stage='verification check finished';try{await this.persist();await unlink(lock);}finally{this.running=false;this.wakeQueuedInbox();}}
 }
 async reconcileReceipts(){
  if(this.running)throw Error('Wait for the current worker operation');
  const lock=path.join(this.home,'worker-run.lock'),handle=await open(lock,'wx',0o600);await handle.writeFile(JSON.stringify({pid:process.pid,operation:'read-only receipt recovery'}));await handle.close();this.running=true;
  try{const adapter=this.adapter||{recoverReceipt:async a=>({confirmed:false,posting:a.url})};const result=await reconcileApplications({home:this.home,adapter});this.status.reconciled=result;this.status.campaign=await campaignProgress({home:this.home});return result;}
  finally{try{await this.persist();await unlink(lock);}finally{this.running=false;this.wakeQueuedInbox();}}
 }
}
