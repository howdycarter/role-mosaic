import {ApplicationStore, digest, postingKey} from './applications.js';
import {roleTrack, selectTrackResume, tracks} from './quality.js';
import {canonical} from './core.js';

const file = 'finite-application-batch.json';
export const activeBatch = Symbol('validated finite application batch');
const companyKey = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export async function configureApplicationBatch({home, jobs: selections, employerLimits=[], evidence, confirm, expiresAt, now=()=>new Date()}) {
 if (confirm !== 'apply-once-to-exact-shortlist-without-daily-count' || !evidence?.trim() ||
     !Array.isArray(selections) || !selections.length || selections.length>500) throw Error('Explicit finite shortlist authorization is required');
 if (expiresAt !== undefined && !(Date.parse(expiresAt)>now().getTime())) throw Error('Invalid finite shortlist expiry');
 for (const rule of employerLimits) {
  if (!rule.company?.trim() || !Number.isInteger(rule.max) || rule.max<1 ||
      !(Number.isInteger(rule.days) && rule.days>0 || Number.isInteger(rule.months) && rule.months>0) ||
      !/^https:\/\//.test(rule.source||'')) throw Error('Employer limit requires a published source, count and rolling period');
 }
 const store=new ApplicationStore(home);
 return store.lock(async()=>{
  const [inventory,policy,profile,search,previous]=await Promise.all([
   store.read('jobs.json',[]),store.read('application-policy.json',{}),store.read('application-profile.json',{}),
   store.read('search.json',{}),store.read(file,null),
  ]);
  if (!policy.enabled || policy.submissionMode!=='automatic' || !policy.automationRiskAcknowledged ||
      !profile.verified || digest(profile)!==policy.verifiedProfileSha256)throw Error('Verified automatic application settings are required');
  const indexed=new Map(inventory.map(j=>[j.id,j]));
  const members=selections.map(row=>{
   const j=indexed.get(row.id);
   if (!j || !tracks.includes(row.track) || !row.url || !(postingKey(j.url)===postingKey(row.url) || canonical(j.url)===canonical(row.url))) {
    throw Error('Shortlist job identity or selected track is invalid: '+String(row.id));
   }
   return {id:j.id,url:canonical(j.url),postingKey:postingKey(j.url),company:j.company,title:j.title,track:row.track};
  });
  if(new Set(members.map(j=>j.id)).size!==members.length || new Set(members.map(j=>j.postingKey)).size!==members.length)throw Error('Duplicate shortlist posting');
  const resumes={};
  for (const track of new Set(members.map(j=>j.track))) {
   const pdf=await selectTrackResume(home,track);
   if (pdf.sha256)resumes[track]=pdf.sha256;
  }
  const scope={members,resumes,employerLimits,evidence:evidence.trim(),profileSha256:digest(profile),searchSha256:digest(search),
   dailyBudgetUsd:policy.dailyBudgetUsd,timezone:policy.timezone,maxPerDay:policy.maxPerDay,
   baseGrantId:policy.standingAuthorization?.enabled?policy.standingAuthorization.id:null,...(expiresAt?{expiresAt}:{})};
  const id=digest(scope);
  if(previous?.id===id){
   if(previous.enabled!==true || digest(previous.scope)!==id)throw Error('Shortlist is revoked or changed');
   return {id,count:members.length};
  }
  if(previous?.enabled)throw Error('Another finite application shortlist is already active');
  await store.write(file,{id,enabled:true,createdAt:now().toISOString(),scope});
  return {id,count:members.length};
 });
}

export async function cancelApplicationBatch({home,id}) {
 const store=new ApplicationStore(home),record=await store.read(file,null);
 if(!record || record.id!==id)throw Error('Unknown shortlist');
 await store.write(file,{...record,enabled:false,revokedAt:new Date().toISOString()});
}

export async function readApplicationBatch(store,id,at=new Date()){
 const record=await store.read(file,null);
 if(!record?.enabled || record.id!==id || digest(record.scope)!==id ||
    record.scope.expiresAt && !(Date.parse(record.scope.expiresAt)>at.getTime()))throw Error('Finite application shortlist is inactive, expired or changed');
 return record.scope;
}

// This effective policy exists only for this member and call. The dashboard
// and scheduled worker continue to use the ordinary persisted daily count.
export async function batchPolicyFor(store,request,job,at,adapter) {
 if(!request || !job || adapter?.transport!=='playwright')throw Error('A single native shortlist member is required');
 const [scope,base]=await Promise.all([readApplicationBatch(store,request.id,at),store.read('application-policy.json',{})]);
 const member=scope.members.find(j=>j.id===request.jobId);
 if(!member || job.id!==member.id || canonical(job.url)!==member.url || job.company!==member.company ||
    job.title!==member.title || roleTrack(job.title)!==member.track)throw Error('Job differs from the authorized shortlist member');
 if(!base.enabled || base.submissionMode!=='automatic' || !base.automationRiskAcknowledged || base.timezone!==scope.timezone ||
    base.dailyBudgetUsd!==scope.dailyBudgetUsd || base.maxPerDay!==scope.maxPerDay ||
    (base.standingAuthorization?.enabled?base.standingAuthorization.id:null)!==scope.baseGrantId)throw Error('Shortlist settings or authorization changed');
 const resume=await selectTrackResume(store.root,member.track);
 if(resume.status!=='approved' || resume.sha256!==scope.resumes[member.track])throw Error('Exact shortlist track PDF requires approval');
 const standingAuthorization={enabled:true,id:request.id,evidence:scope.evidence,resumeTrack:member.track,resumeSha256:resume.sha256,
  profileSha256:scope.profileSha256,searchSha256:scope.searchSha256,maxPerDay:scope.maxPerDay,dailyBudgetUsd:scope.dailyBudgetUsd,timezone:scope.timezone};
 return {...base,applicationResumeTrack:member.track,authorizationMode:'search-rules',standingAuthorization,
  [activeBatch]:{id:request.id,member,employerLimits:scope.employerLimits}};
}

export function employerBatchLimitReached(scope,history,attempts,at,currentAttemptId) {
 if(!scope)return false;
 for(const rule of scope.employerLimits){
  const names=new Set([rule.company,...(rule.aliases||[])].map(companyKey));
  if(!names.has(companyKey(scope.member.company)))continue;
  const date=new Date(at);
  if(rule.months)date.setUTCMonth(date.getUTCMonth()-rule.months);else date.setUTCDate(date.getUTCDate()-rule.days);
  const since=date.toISOString().slice(0,10),prior=new Set();
  for(const row of [...attempts,...history]){
   if(currentAttemptId && (currentAttemptId===row.id || currentAttemptId===row.receiptId))continue;
   if(!names.has(companyKey(row.company)) || !['submitted','applied','confirmed_received','submitted_confirmed','submission_unknown','rejected','interview','offer','withdrawn'].includes(String(row.status||row.outcome||'').toLowerCase()))continue;
   const stamp=String(row.finalActionAt || row.submittedAt || row.appliedAt || row.date || row.day || row.createdAt || '').slice(0,10);
   if(stamp && stamp<since)continue;
   const url=row.posting||row.url;
   let key;try{key=postingKey(url);}catch{key=row.postingKey || row.receiptId || row.id || digest(row);}
   prior.add(key);
  }
  if(prior.size>=rule.max)return true;
 }
 return false;
}
