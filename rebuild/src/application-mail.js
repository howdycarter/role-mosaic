// Mail evidence is a reporting overlay. The submission worker never reads or writes it.
import { postingKey, samePosting } from './applications.js';
import { confirmedReceipt, reportingLedger } from './outcomes.js';

const norm = value => String(value || '').normalize('NFKC').toLowerCase().replace(/&amp;|&/g,' and ').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const words = (text, term) => term && (' '+text+' ').includes(' '+term+' ');
export const ats = ['ashbyhq.com','greenhouse-mail.io','greenhouse.io','lever.co','hire.lever.co','myworkday.com','myworkdayjobs.com','gem.com','smartrecruiters.com','workablemail.com','recruitingbypaycor.com'];
const under = (domain, base) => domain === base || domain.endsWith('.'+base);
const receipt = /\b(?:(?:thank you|thanks) for (?:taking the time to (?:apply|submit your application)|applying|submitting your application|your application)|(?:we(?:'ve| have)? (?:successfully )?received|we have|we've got) your application|your application (?:has been|was) (?:successfully )?(?:received|submitted))\b/i;
const rules = [
 ['rejected',/\b(?:we(?:'ve| have)? (?:decided|chosen) (?:not to (?:move|proceed)|to (?:move forward|proceed) with (?:other|another))|(?:will not|won't|will no longer|unable to) (?:be (?:moving|proceeding)|move forward|proceed) with your (?:application|candidacy)|your application (?:was|has been) (?:unsuccessful|declined))\b/i],
 ['hired',/\b(?:thank you for accepting (?:our|the) (?:job |employment )?offer|we(?:'re| are) (?:thrilled|excited|delighted) (?:that )?you(?:'ve| have) accepted (?:our|the) offer|we(?:'re| are) confirming your (?:employment )?start date|your first day (?:with us|at [\w .-]{1,50}) (?:is|will be))\b/i],
 ['offer',/\b(?:we(?:'re| are) (?:pleased|delighted|excited|happy) to (?:extend (?:you )?(?:a|an|the) (?:job |employment )?offer|offer you (?:the|a) (?:role|position))|(?:attached (?:is|you(?:'ll| will) find)|please (?:find attached|review|sign)) your (?:formal |employment |job )?offer letter)\b/i],
 ['interview',/\b(?:thank you|thanks) for (?:interviewing with (?:us|our team|me)|(?:taking the time to )?interview with (?:us|our team|me))\b/i],
 ['interview-invite',/\b(?:interview confirmation|(?:schedule your interview with|(?:pleased to )?confirm your interview|confirmed the (?:below )?details for your interview)|(?:we(?:'d| would) (?:like|love) to|i(?:'d| would) (?:like|love) to) (?:invite you (?:to|for) (?:an? |the |our |a first.round )?(?:(?:technical|first.round|virtual|onsite|panel|video|phone) )?interview|(?:schedule|set up|arrange) (?:an? |the )?(?:(?:initial|technical|virtual|phone|video|panel) )?interview)|please (?:schedule|book|select a time for) your (?:[\w-]+ )?interview|your (?:[\w-]+ )?interview (?:is|has been) (?:scheduled|confirmed))\b/i],
 ['screen-invite',/\b(?:we(?:'d| would)|i(?:'d| would)) (?:like|love) to (?:schedule|set up|arrange) (?:an? )?(?:initial |recruiter |phone )?(?:screen(?:ing)?|introductory call)\b/i]
];
function signals(message) {
 const text = (message.subject+'\n'+message.text).replace(/[’‘]/g,"'").split(/(?:^|\n)\s*(?:>|On .{3,230}wrote:|-{2,}\s*(?:Original Message|Forwarded message))/im)[0];
 // Conditional descriptions of the recruiting process are not observed milestones.
 const clauses = text.split(/(?:\n+|(?<=[.!?])\s+)/).filter(s=>!/(?:\bif\b|\bshould (?:we|you)\b|\bmay (?:be|receive)\b|\b(?:cancelled|canceled|rescind(?:ed)?)\b)/i.test(s));
 const cancelled=/\b(?:cancel(?:led|ed|lation)|rescind(?:ed)?)\b/i.test(text);
 const stages=rules.filter(([stage,r])=>!(cancelled&&['interview-invite','offer','hired'].includes(stage))&&clauses.some(s=>r.test(s))).map(([stage])=>stage);
 return {receipt:clauses.some(s=>receipt.test(s)),stages};
}
function dateOf(a) {return a.submittedAt || a.finalActionAt || a.createdAt;}
function key(raw) {try{return postingKey(raw);}catch{return '';}}
export async function withArchivedReceipts(store,native) {
 const known=new Set(native.filter(confirmedReceipt).map(a=>key(a.url)));
 const state=await store.read('application-email.json',{});
 const archive=[...await store.read('application-mail-archive.json',[]),...(state.reviewedPostings||[])];
 const imported=await store.read('application-material-records.json',{});
 const rows=[...native,...archive.filter(a=>confirmedReceipt(a)&&!known.has(key(a.url))),...(imported.external||[])];
 return rows.map(a=>{
  const material=typeof a.id==='string' ? imported.historical?.[a.id.replace(/^archive:/,'')] : undefined;
  if(!material || !confirmedReceipt(a) || !samePosting(a.url,material.url) || a.resumeSha256!==material.resumeSha256)return a;
  return {...a,homepageField:material.homepageField===true,resumeHomepage:material.resumeHomepage===true};
 });
}
export function targets(native, history, config={}) {
 const postings = new Map();
 for (const a of reportingLedger(native,history)){
  if (!(confirmedReceipt(a)||a.status==='submission_unknown')||!samePosting(a.url,a.url)||!Number.isFinite(Date.parse(dateOf(a))))continue;
  const k=postingKey(a.url), prev=postings.get(k);
  if(!prev||Date.parse(dateOf(a))<Date.parse(dateOf(prev)))postings.set(k,a);
 }
 const tracked = [...postings].map(([k,a])=>{
  const company=norm(a.company), aliases=[company,...(config.employers?.[company]?.names||[]).map(norm)].filter(Boolean);
  const titles=[a.title,...(config.titles?.[k]||[])].map(norm);
  const comparable=titles.flatMap(title=>(config.catalog?.[company+'|'+title]||[]));
  const duplicateTitle=comparable.some(other=>other!==k);
  const prior=config.priorContact?.[k];
  return {key:k,duplicateTitle,priorContact:!!prior,company:a.company,title:a.title,url:a.url,since:prior?.since||dateOf(a).slice(0,10),aliases,titles,domains:config.employers?.[company]?.domains||[]};
 });
 const roleOnly=(config.roleOnly||[]).map(r=>({key:'role:'+norm(r.company)+'/'+norm(r.title),company:r.company,title:r.title,since:r.since,
  aliases:[norm(r.company)],titles:[norm(r.title)],domains:r.domains||[],roleOnly:true}));
 return [...tracked,...roleOnly];
}
// Employer-published careers URLs and email addresses corroborate a direct
// sender only when the registered domain itself carries the employer name.
export async function hiringConfig(store) {
 const config=await store.read('application-mail-config.json',{});
 const employers=structuredClone(config.employers||{}), catalog={};
 for(const j of await store.read('jobs.json',[])){
  const brand=norm(j.company),bare=brand.replace(/ /g,'').replace(/com$/,'');
  const k=key(j.url), titleKey=brand+'|'+norm(j.title);
  if(k){catalog[titleKey]||=[];if(!catalog[titleKey].includes(k))catalog[titleKey].push(k);}
  if(bare.length<3)continue;
  const entry=employers[brand]||{};
  const hosts=[String(j.url||''),String(j.description||'')].join(' ').matchAll(/(?:https?:\/\/|@)([a-z0-9.-]+\.[a-z]{2,})(?=[^a-z.0-9-]|$)/gi);
  for(const [,host] of hosts){
   const parts=host.toLowerCase().split('.');
   const suffix=parts.pop(),label=parts.pop();
   if(label!==bare||!['com','org','io','ai','net','co','dev','health'].includes(suffix))continue;
   entry.domains=[...new Set([...(entry.domains||[]),label+'.'+suffix])];
   employers[brand]=entry;
  }
 }
 return {...config,employers,catalog};
}
function employerMatch(m,t) {
 const head=norm(m.from+' '+m.subject);
 const body=norm(m.text);
 return t.aliases.some(n=>words(head,n)||['at ','joining ','interest in ','applied to ','applying to ','application to ','team at ','on behalf of '].some(prefix=>words(body,prefix+n))||words(body,'the '+n+' team')) || t.domains.some(d=>under(m.domain,d));
}
function titleMatch(m,title){
 // A role embedded inside a longer title (e.g. Director vs Senior Director) is insufficient.
 const raw = [m.subject,...m.subject.split(/\s+[–—-]\s+|[:|]/),...String(m.text).split(/[.!?\n]+/)].map(norm);
 return raw.some(s=>{
  const offset=(' '+s+' ').indexOf(' '+title+' ');
  if(offset<0)return false;
  const left=s.slice(0,offset).trim(), right=s.slice(offset+title.length).trim();
  return (!left||/\b(?:the|our|your|to|for|regarding|position|role|interview|application|offer)$/.test(left)) &&
   (!right||/^(?:role|position|opening|job|at|with|interview|application|offer)(?: |$)/.test(right));
 });
}
function conflictingTitle(text,t,history){
 return history.some(r=>{
  const company=norm(r.company), title=norm(r.role||r.title), k=key(r.posting||r.url||r.post_url);
  return k && k!==t.key && t.aliases.includes(company) && title && (t.titles.includes(title)||titleMatch(text,title));
 });
}
export function assessMail(m, postings, history=[], bindings=[]) {
 if(!/^[a-f0-9]{6,32}$/i.test(m.id)||!/^[a-f0-9]{6,32}$/i.test(m.thread)||!/^\d{4}-\d{2}-\d{2}$/.test(m.date)||!m.authenticated||!m.recipient||
  /(?:verification|security|one[- ]time) (?:code|pin)|\b(?:job alert|jobs for you|new jobs|talent digest)\b/i.test(m.subject))return null;
 const signal=signals(m);
 const eligible=postings.filter(t=>t.since<=m.date);
 const urls=String(m.text).match(/https:\/\/[^\s<>"\]]+/g)||[];
 const bound=new Set(bindings.filter(b=>b.id!==m.id && b.thread===m.thread && b.domain===m.domain && b.date<=m.date).map(b=>b.key));
 const company=eligible.filter(t=>(ats.some(d=>under(m.domain,d))||t.domains.some(d=>under(m.domain,d))) && employerMatch(m,t));
 const threaded=eligible.filter(t=>bound.size===1&&bound.has(t.key));
 const pool=[...new Map([...company,...threaded].map(t=>[t.key,t])).values()];
 if(!pool.length){
  const possible=eligible.filter(t=>employerMatch(m,t)&&t.titles.some(title=>titleMatch(m,title)));
  if(possible.length&&(signal.receipt||signal.stages.length))return {review:true,id:m.id,date:m.date,companies:[...new Set(possible.map(t=>t.company))],reason:'Verify sender and posting'};
  return null;
 }
 const direct=pool.filter(t=>t.url && urls.some(u=>samePosting(u.replace(/[),.;]+$/,''),t.url)));
 const claimed=new Set(history.filter(r=>r.receipt_gmail_id===m.id).map(r=>key(r.posting||r.url||r.post_url)).filter(Boolean));
 const anchored=company.filter(t=>claimed.size===1 && claimed.has(t.key));
 const named=pool.filter(t=>t.titles.some(title=>titleMatch(m,title))&&!conflictingTitle(m,t,history));
 const exact=direct.length?direct:anchored.length?anchored:named;
 // Gmail sometimes groups several openings under the same generic receipt subject.
 // Never use a thread by itself to turn a fresh application acknowledgement into a match.
 let match=exact.length===1 && (!claimed.size || (claimed.size===1 && claimed.has(exact[0].key))) ? exact[0] : null;
 if(match?.duplicateTitle && !direct.length && !anchored.length){
  match={...match,key:'role:'+norm(match.company)+'/'+norm(match.title),roleOnly:true};
 }
 const reviewable=signal.receipt||signal.stages.length||/\b(interview|offer letter|employment offer|start date|hiring decision|next steps)\b/i.test(m.subject);
 if(!reviewable)return null;
 // Generic receipt subjects can cover dozens of openings. An explicitly named,
 // unrelated role is neither an outcome nor a task for the applicant.
 const explicit=[...String(m.text).matchAll(/(?:application for|interest in|applying for|to apply for) (?:our |the )([^.!?\n]{3,150}?) (?:role|position)\b/gi)].map(v=>norm(v[1]));
 if(!match && explicit.length && !pool.some(t=>t.titles.some(title=>explicit.some(e=>e===title || e.split(' ').filter(w=>w.length>3&&title.split(' ').includes(w)).length>=Math.max(2,Math.min(e.split(' ').length,title.split(' ').length)-1)))))return null;
 if(!match||!signal.receipt&&!signal.stages.length)return {review:true,id:m.id,date:m.date,companies:[...new Set(pool.map(t=>t.company))],reason:match?'Stage needs review':'Posting needs review'};
 return {id:m.id,thread:m.thread,date:m.date,domain:m.domain,key:match.key,...(match.priorContact?{attribution:'prior-contact'}:{}),...(match.roleOnly?{company:match.company,title:match.title}:{}),receipt:signal.receipt,stages:signal.stages,...(m.receivedAt && m.receivedAt.slice(0,10)===m.date ? {receivedAt:m.receivedAt} : {})};
}
export function mailProjection(evidence, native, history) {
 const tracked=targets(native,history), rows=[],events=[], mailKeys=new Set();
 const confirmed=new Map();
 for(const a of reportingLedger(native,history))if(confirmedReceipt(a))confirmed.set(postingKey(a.url),a);
 for(const m of [...(evidence?.matches||[])].sort((a,b)=>a.date.localeCompare(b.date))){
  const t=tracked.find(p=>p.key===m.key);
  if(!t||!m.receipt||mailKeys.has(t.key))continue;
  mailKeys.add(t.key);
  const row={id:'mail:'+t.key,company:t.company,title:t.title,url:t.url,status:'submitted',source:'employer email',submittedAt:m.date,
   caseStudyUse:'unknown',receipt:{confirmed:true,posting:t.url,text:'Gmail '+m.id,verifiedAt:m.date}};
  if(!confirmed.has(t.key)){
   // Preserve verified form readback or the sent email when the receipt arrives later.
   // A second attempt makes the materials ambiguous, even when both target the same posting.
   const attempts=native.filter(a=>a.status==='submission_unknown' && samePosting(a.url,t.url));
   if(attempts.length===1){
    const a=attempts[0], dispatch=Date.parse(a.finalActionAt);
    const received=Date.parse(m.receivedAt || m.date);
    if(Number.isFinite(dispatch) && dispatch<=received && ['included','not-included'].includes(a.caseStudyUse)){
     Object.assign(row,{caseStudyUse:a.caseStudyUse,caseStudy:a.caseStudy});
     if(a.sentCases?.length)row.sentCases=a.sentCases;
     if(a.sentGmailId)row.sentGmailId=a.sentGmailId;
     if(a.homepageField)row.homepageField=true;
    }
   }
   confirmed.set(t.key,row);
  }
  rows.push(row);
 }
 for(const m of evidence?.matches||[]){
  const a=confirmed.get(m.key);
  if(!a||(m.date<dateOf(a).slice(0,10)&&m.attribution!=='prior-contact'))continue;
  for(const stage of m.stages)events.push({attemptId:a.id,postingKey:m.key,stage,date:m.date,reference:'Gmail '+m.id,attribution:m.attribution||'same-posting'});
 }
 return {rows,events,confirmed};
}
export async function receiveBatch(store, messages, config) {
 return store.lock(async()=>{
  const native=await withArchivedReceipts(store,await store.read('application-ledger.json',[])), history=await store.read('history.json',[]);
  const postings=targets(native,history,config), evidence=await store.read('application-email.json',{matches:[],review:[]});
  const found=new Map(evidence.matches.map(m=>[m.id,m])), review=new Map(evidence.review.map(m=>[m.id,m]));
  const reviewed=new Map((evidence.reviewed||[]).map(d=>[d.id,d]));
  for(const m of messages.sort((a,b)=>a.date.localeCompare(b.date))){
   const prior=reviewed.get(m.id);
   if(prior && prior.scope!=='unresolved')continue;
   const result=assessMail(m,postings,history,[...found.values()]);
   if(prior && (!result || result.review || result.key.startsWith('role:')))continue;
   if(prior)reviewed.delete(m.id);
   found.delete(m.id);review.delete(m.id);
   if(!result)continue;
   if(result.review)review.set(m.id,result);
   else {found.set(m.id,result);review.delete(m.id);}
  }
  await store.write('application-email.json',{...evidence,reviewed:[...reviewed.values()],matches:[...found.values()],review:[...review.values()]});
 });
}
export async function mailReport(store,native,history){
 native=await withArchivedReceipts(store,native);
 const evidence=await store.read('application-email.json',{}), config=await store.read('application-mail-config.json',{});
 const {rows,events,confirmed}=mailProjection(evidence,native,history);
 const observedRoles=new Map((evidence.matches||[]).filter(m=>m.key.startsWith('role:')&&m.company&&m.title).map(m=>[m.key,m]));
 const roleOnly=[...observedRoles.values()].map(t=>{
  const found=(evidence.matches||[]).filter(m=>m.key===t.key);
  return {company:t.company,title:t.title,receipt:found.find(m=>m.receipt)?.id,timeline:found.flatMap(m=>m.stages.map(stage=>({stage,date:m.date,gmailId:m.id})))};
 }).filter(r=>r.timeline.length||r.receipt);
 const pending=(evidence.matches||[]).filter(m=>!m.key.startsWith('role:')&&!confirmed.has(m.key)&&m.stages.length).map(m=>({id:m.id,date:m.date,companies:[native.find(a=>key(a.url)===m.key)?.company||'Tracked employer'],reason:'Employer response found. Application receipt needs review'}));
 const checks=new Map((evidence.uncertainChecks||[]).map(c=>[key(c.url),c]));
 const unresolved=targets(native,history).filter(t=>!confirmed.has(t.key)).map(({company,title,url,key})=>{
  const check=checks.get(key);
  const external=native.find(a=>a.source==='external application record' && samePosting(a.url,url));
  return {company,title,url,...(check?{checkedOn:check.date,reason:check.reason}:{}),
   ...(external?{submissionEvidence:external.evidenceLabel,sentGmailId:external.sentGmailId,sentCases:external.sentCases,
     homepageField:external.homepageField===true,sourceUrl:external.sourceUrl}:{})};

 });
 const reviewedOpen=new Set((evidence.reviewed||[]).filter(d=>d.scope==='unresolved').map(d=>d.id));
 const queue=evidence.review||[];
 return {ledger:reportingLedger([...native,...rows],history),events:[...await store.read('application-outcomes.json',[]),...events],
  mail:{mailbox:config.mailbox,roleOnly,lastReviewed:evidence.lastReviewed||null,lastSuccess:evidence.lastSuccess||null,lastAttempt:evidence.lastAttempt||null,error:evidence.error||null,unresolved,reviewed:(evidence.reviewed||[]).map(({id,scope,company,title,url,date,reason,receipt,stages})=>({id,scope,company,title,url,date,reason,receipt,stages})),review:[...queue.filter(m=>!reviewedOpen.has(m.id)),...pending],awaitingEvidence:queue.filter(m=>reviewedOpen.has(m.id))}};
}
