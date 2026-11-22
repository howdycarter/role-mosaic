import {open,unlink} from 'node:fs/promises';
import path from 'node:path';
import {ApplicationStore,prepareApplications,runApplications,postingKey,supportedPosting} from './applications.js';
import {batchPolicyFor,readApplicationBatch} from './application-batch.js';
import {loadEvidence,selectTrackResume,roleTrack} from './quality.js';
import {reviewWithEvidence} from './evidence-review.js';
import {createHistoryLookup} from './core.js';

/** Process only the immutable selection. The caller owns any browser with an outstanding draft. */
export async function runFiniteApplicationBatch({home,id,adapterFactory,jobIds,now=()=>new Date()}) {
 const store=new ApplicationStore(home),scope=await readApplicationBatch(store,id,now());
 const requested=jobIds===undefined?scope.members:scope.members.filter(j=>jobIds.includes(j.id));
 if(jobIds!==undefined && (!Array.isArray(jobIds) || new Set(jobIds).size!==jobIds.length || requested.length!==jobIds.length))throw Error('Unrecognized or duplicate finite batch selection');
 const lock=path.join(home,'worker-run.lock'),handle=await open(lock,'wx',0o600);
 try{
  await handle.writeFile(JSON.stringify({pid:process.pid,startedAt:now().toISOString(),operation:'finite shortlist'}));
  const [jobs,history,attempts,reviews,evidence,old]=await Promise.all([
   store.read('jobs.json',[]),store.read('history.json',[]),store.read('application-ledger.json',[]),
   store.read('quality-reviews.json',{}),loadEvidence(home),store.read('finite-application-batch-results.json',null),
  ]);
  const results=old?.id===id?old.results:{};
  const jobMap=new Map(jobs.map(j=>[j.id,j])),resumes=new Map();
  for(const track of Object.keys(scope.resumes))resumes.set(track,await selectTrackResume(home,track));
  const known=createHistoryLookup(history),byPosting=new Map(),byJob=new Map();
  for(const a of attempts){
   if(a.status==='preflight_hold')continue;
   if(a.jobId)byJob.set(a.jobId,a);
   try{byPosting.set(a.postingKey||postingKey(a.url),a);}catch{/* Legacy rows may lack posting URLs. */}
  }
  let adapter;
  async function runMember(m) {
   const job=jobMap.get(m.id),attempt=byJob.get(m.id)||byPosting.get(m.postingKey);
   if(attempt)return {status:attempt.status,attemptId:attempt.id,confirmed:attempt.status==='submitted'&&attempt.receipt?.confirmed===true};
   if(!job)return {status:'missing_listing'};
   if(known(job))return {status:'prior_application'};
   if(!['new','saved'].includes(job.status||'new') || job.listingState==='unlisted')return {status:'inactive_listing'};
   if(!supportedPosting(job.url))return {status:'unsupported_employer_form'};
   if(job.title!==m.title || job.company!==m.company || postingKey(job.url)!==m.postingKey || roleTrack(job.title)!==m.track)return {status:'posting_or_track_changed'};
   const resume=resumes.get(m.track);
   if(resume?.status!=='approved'||resume.sha256!==scope.resumes[m.track])return {status:'track_resume_approval_required'};
   const decision=reviewWithEvidence(job,evidence,resume,reviews,now());
   if(!decision.assessment.ready)return {status:'role_evidence_required',reasons:decision.assessment.reasons,questions:decision.applicantQuestions||[]};
   const batch={id,jobId:job.id};
   await batchPolicyFor(store,batch,job,now(),{transport:'playwright'});
   if(!adapter)adapter=await adapterFactory();
   const plan=await prepareApplications({home,jobIds:[job.id],limit:1,batch,adapter,now});
   if(!plan.packets.length)return {status:'preflight_hold',reason:plan.held[0]?.reason||'Eligibility or prior activity prevents submission',questions:plan.held[0]?.questions||[]};
   const [result]=await runApplications({home,batch,adapter,packetIds:[plan.packets[0].id],now});
   return {status:result?.status||'no_action',...(result?.id?{attemptId:result.id}:{}),
    ...(result?.reason?{reason:result.reason}:{}),confirmed:result?.status==='submitted'&&result?.receipt?.confirmed===true};
  }
  for(const [i,m] of requested.entries()){
   await readApplicationBatch(store,id,now());
   const r=await runMember(m);
   results[m.id]={...r,checkedAt:now().toISOString()};
   if(i%25===0 || r.attemptId || i===requested.length-1)await store.write('finite-application-batch-results.json',{id,results,updatedAt:now().toISOString()});
  }
  return {id,results,adapter};
 }finally{await handle.close();await unlink(lock);}
}
