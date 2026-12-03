import {mailReport} from './application-mail.js';
import { loadEvidence } from './quality.js';
import { randomUUID } from 'node:crypto';
import { ApplicationStore, digest, postingKey, samePosting } from './applications.js';
import { mongoEmbedRoute } from './greenhouse-embed.js';

const stages = ['screen-invite', 'interview-invite', 'interview', 'offer', 'hired', 'rejected', 'closed', 'alternate-lead'];
const progression = new Set(['screen-invite', 'interview-invite', 'interview', 'offer', 'hired']);
const dayMs = 86_400_000;
const utcDay = date => date.toISOString().slice(0, 10);

// Greenhouse redirects its older hosted board domain to the current domain.
function receiptMatchesPosting(received, requested) {
  const hosts = new Set(['boards.greenhouse.io', 'job-boards.greenhouse.io']);
  function hostedJob(raw) {
    try {
      const url = new URL(raw);
      if (url.protocol !== 'https:' || url.port || url.username || url.password || !hosts.has(url.hostname)) return null;
      const match = url.pathname.match(/^\/([^/]+)\/jobs\/(\d+)(?:\/confirmation)?\/?$/);
      if (!match || postingKey(raw) !== 'greenhouse:' + match[2]) return null;
      return [match[1], match[2]];
    } catch { return null; }
  }
  try {
    const embed = mongoEmbedRoute(requested);
    if (embed) {
      const receipt = mongoEmbedRoute(received);
      if (receipt) return receipt.kind === 'form' && receipt.key === embed.key;
      const hosted = hostedJob(received);
      return !!hosted && hosted[0] === embed.board && hosted[1] === embed.id;
    }
    if (![received, requested].some(raw => hosts.has(new URL(raw).hostname))) return samePosting(received, requested);
  } catch { return false; }
  const a = hostedJob(received), b = hostedJob(requested);
  return !!a && !!b && a[0] === b[0] && a[1] === b[1];
}

export function confirmedReceipt(attempt) {
  const receipt = attempt?.receipt;
  if (attempt?.status !== 'submitted' || receipt?.confirmed !== true ||
      ![receipt.text, receipt.confirmationText].some(text => typeof text === 'string' && text.trim()) ||
      !receiptMatchesPosting(receipt.posting, attempt.url)) return null;
  const time = Date.parse(attempt.submittedAt ?? receipt.verifiedAt ?? attempt.createdAt);
  if (!Number.isFinite(time)) return null;
  return { key: postingKey(attempt.url), time };
}

// Project only dated, receipt-backed imports onto the reporting ledger. The
// original history rows and the worker's submission ledger remain independent.
export function reportingLedger(ledger, history = []) {
 const keysByReceipt=new Map(), candidates=[];
 for(const row of history){
  const url=row.posting || row.post_url || row.url, email=row.receipt_gmail_id;
  if(!url || typeof email!=='string' || !email.trim())continue;
  let key;
  try {
   const parsed=new URL(url);
   if(!/\/[a-z0-9_-]*[0-9][a-z0-9_-]*(?:\/|$)/i.test(parsed.pathname) && !parsed.searchParams.has('gh_jid'))continue;
   key=postingKey(url);
   if(!samePosting(url,url))continue;
  }catch{continue;}
  const claims=keysByReceipt.get(email)||new Set();claims.add(key);keysByReceipt.set(email,claims);
  if(!['submitted','submitted_confirmed'].includes(row.status) || !['confirmed_received','confirmed_on_page'].includes(row.outcome))continue;
  const when=row.submittedAt || row.date_submitted || row.date_applied || row.submitted_at || row.date;
  if(!/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(when||'') || !Number.isFinite(Date.parse(when)))continue;
  candidates.push({key,email,entry:{id:'history:'+digest(key),company:row.company,title:row.role,url,status:'submitted',
   submittedAt:when,resumeSha256:row.resumeSha256,source:'imported receipt',
   receipt:{confirmed:true,text:'Employer receipt recorded in application history',posting:url,verifiedAt:when}}});
 }
 const result=[...ledger],seen=new Set();
 for(const {key,email,entry} of candidates.sort((a,b)=>Date.parse(a.entry.submittedAt)-Date.parse(b.entry.submittedAt))){
  if(seen.has(key)||keysByReceipt.get(email).size!==1)continue;
  seen.add(key);result.push(entry);
 }
 return result;
}
export function summarizeOutcomes(ledger, events, { now = new Date(), resumeSha256 } = {}) {
  const postings = new Map();
  const confirmedAttempts = new Map();
  const uncertain = new Set();
  let unverifiedSubmitted = 0;
  for (const attempt of ledger) {
    if (resumeSha256 && attempt.resumeSha256 !== resumeSha256) continue;
    const receipt = confirmedReceipt(attempt);
    if (receipt && receipt.time <= now.getTime()) {
      confirmedAttempts.set(attempt.id, receipt.key);
      const previous = postings.get(receipt.key);
      if (!previous || receipt.time < previous.time) postings.set(receipt.key, receipt);
    } else if (attempt.status === 'submitted') {
      unverifiedSubmitted++;
    } else if (attempt.status === 'submission_unknown' && samePosting(attempt.url, attempt.url)) {
      uncertain.add(postingKey(attempt.url));
    }
  }
  const byPosting = new Map();
  for (const event of events) {
    if (confirmedAttempts.get(event.attemptId) !== event.postingKey || !postings.has(event.postingKey) ||
        !stages.includes(event.stage) || event.date > utcDay(now)) continue;
    if (!byPosting.has(event.postingKey)) byPosting.set(event.postingKey, []);
    byPosting.get(event.postingKey).push(event);
  }
  const observed = Object.fromEntries(stages.map(stage => [stage, 0]));
  let priorContact = 0, mature = 0, advanced = 0, noRecordedOutcome = 0;
  for (const [key, receipt] of postings) {
    uncertain.delete(key);
    const recorded = byPosting.get(key) ?? [];
    for (const stage of new Set(recorded.map(event => event.stage))) observed[stage]++;
    if (!recorded.length) noRecordedOutcome++;
    if (recorded.some(event => event.attribution === 'prior-contact')) {
      priorContact++;
      continue;
    }
    const firstDay = Date.parse(utcDay(new Date(receipt.time)));
    const today = Date.parse(utcDay(now));
    if (today - firstDay < 30 * dayMs) continue;
    mature++;
    if (recorded.some(event => progression.has(event.stage) && Date.parse(event.date) >= firstDay &&
        Date.parse(event.date) - firstDay < 30 * dayMs)) advanced++;
  }
  const applications=Array.from(postings,([key,receipt])=>{
    const attempts=ledger.filter(a=>confirmedAttempts.get(a.id)===key);
    const includedSets=attempts.filter(a=>a.caseStudyUse==='included').map(a=>a.sentCases?.length?a.sentCases:a.caseStudy?[a.caseStudy]:[]).filter(group=>group.length);
    const includedLinks=new Set(includedSets.map(group=>group.map(c=>c.url).sort().join(' ')));
    const mixed=includedLinks.size>1 || includedLinks.size>0 && attempts.some(a=>a.caseStudyUse==='not-included');
    const primary=attempts.find(a=>a.caseStudyUse==='included') || attempts.find(a=>a.source!=='imported receipt' && a.source!=='employer email') || attempts.find(a=>a.source==='imported receipt') || attempts[0];
    const timeline=(byPosting.get(key)||[]).map(({stage,date,attribution,reference})=>({stage,date,attribution,...(/^Gmail [a-f0-9]{6,32}$/i.test(reference||'')?{gmailId:reference.slice(6)}:{})}))
      .sort((a,b)=>a.date.localeCompare(b.date)||stages.indexOf(a.stage)-stages.indexOf(b.stage));
    const mailReceipt=attempts.find(a=>a.source==='employer email' && /^Gmail [a-f0-9]{6,32}$/i.test(a.receipt?.text||''));
    return {emailConfirmed:!!mailReceipt,...(mailReceipt?{gmailId:mailReceipt.receipt.text.slice(6)}:{}),
      ...(includedSets[0]?.length>1 && !mixed?{sentCases:includedSets[0]}:{}),
      ...(attempts.some(a=>a.homepageField)?{homepageField:true}:{}),...(attempts.some(a=>a.resumeHomepage)?{resumeHomepage:true}:{}),id:primary.id,company:primary.company,title:primary.title,url:primary.url,date:utcDay(new Date(receipt.time)),caseStudy:mixed?null:primary.caseStudy||null,
      caseStudyUse:mixed?'mixed':primary.caseStudyUse||'unknown',timeline};
  }).sort((a,b)=>b.date.localeCompare(a.date)||String(a.company).localeCompare(String(b.company)));
  const groups=new Map();
  for(const app of applications){
    const included=app.caseStudyUse==='included' && (app.sentCases?.length
      ? {title:app.sentCases.map(c=>c.title).sort().join(' + '),url:app.sentCases.map(c=>c.url).sort().join(' ')}
      : app.caseStudy);
    const key=included?included.url:app.caseStudyUse;
    const group=groups.get(key)||{label:included?included.title:key==='unknown'?'Case study unknown':key==='mixed'?'Different case studies across submissions':'Case study not included',applications:0,invitations:0,interviews:0,offers:0,hires:0};
    group.applications++;
    const observed=new Set(app.timeline.filter(e=>e.attribution!=='prior-contact').map(e=>e.stage));
    if(observed.has('interview-invite'))group.invitations++;
    if(observed.has('interview'))group.interviews++;
    if(observed.has('offer'))group.offers++;
    if(observed.has('hired'))group.hires++;
    groups.set(key,group);
  }
  return {
    applications,byCaseStudy:[...groups.values()],
    confirmed: postings.size, unresolved: uncertain.size, unverifiedSubmitted, noRecordedOutcome,
    observed, priorContact,
    first30Days: { mature, advanced, pending: postings.size - priorContact - mature,
      recordedProgressionRate: mature ? advanced / mature : null },
  };
}

export async function recordOutcome(home, { attempt: id, stage, date, reference, attribution = 'same-posting' }, now = new Date()) {
  if (!stages.includes(stage)) throw Error('Choose an outcome stage: ' + stages.join(', '));
  if (!['same-posting', 'prior-contact'].includes(attribution)) throw Error('Choose same-posting or prior-contact attribution');
  const time = Date.parse(date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(time) || utcDay(new Date(time)) !== date || date > utcDay(now)) {
    throw Error('Provide a valid UTC outcome date, today or earlier');
  }
  if (typeof reference !== 'string' || !reference.trim() || reference.length > 240 || /[\r\n]/.test(reference)) {
    throw Error('Provide a short source reference, such as an email message ID');
  }
  const store = new ApplicationStore(home);
  return store.lock(async () => {
    const {ledger} = await mailReport(store,await store.read('application-ledger.json', []), await store.read('history.json', []));
    const attempt = ledger.find(entry => entry.id === id);
    const receipt = confirmedReceipt(attempt);
    if (!receipt) throw Error('An exact attempt ID with a confirmed employer receipt is required');
    if (date < utcDay(new Date(receipt.time)) && attribution !== 'prior-contact') {
      throw Error('This outcome predates submission. Use prior-contact attribution for verified earlier contact.');
    }
    const events = await store.read('application-outcomes.json', []);
    const event = { postingKey: receipt.key, attemptId: id, stage, date, reference: reference.trim(), attribution };
    if (events.some(row => row.postingKey === receipt.key && row.stage === stage && row.date === date &&
        row.reference === event.reference && row.attribution === attribution)) return { recorded: false, stage, date };
    await store.write('application-outcomes.json', [...events, { ...event, recordedAt: now.toISOString() }]);
    return { recorded: true, stage, date };
  });
}

// A packet is a recommendation. Only a person who saw the employer receipt
// can record what they actually sent through a manual application.
export async function recordManualReceipt(home, {packetId, date, reference, included, company, title, posting, caseId}, now = new Date()) {
 if(packetId && !/^[a-f0-9]{64}$/.test(packetId))throw Error('Invalid packet identifier');
 if(![true,false,null].includes(included))throw Error('Choose whether the case was included or is unknown');
 if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date))||utcDay(new Date(date))!==date||date>utcDay(now))throw Error('Choose a valid submission date today or earlier');
 if(typeof reference!=='string'||!reference.trim()||reference.length>240||/[\r\n]/.test(reference))throw Error('Enter the employer confirmation reference');
 const store=new ApplicationStore(home);
 return store.lock(async()=>{
  let job,selected,resumeSha256;
  if(packetId){
   const packet=await store.read('packets/'+packetId+'.json',null);
   if(!packet||packet.id!==packetId)throw Error('Prepared packet not found');
   const {id,preparedAt,...payload}=packet;
   if(digest(payload)!==id)throw Error('Packet contents changed');
   if(date<utcDay(new Date(preparedAt)))throw Error('Submission predates the selected packet');
   job=packet.job;selected=packet.caseStudies?.length===1 ? packet.caseStudies[0] : null;
   resumeSha256=packet.quality.resume?.sha256;
  }else{
   const text=value=>typeof value==='string'&&value.trim().length>0&&value.length<=240&&!/[\r\n]/.test(value);
   if(!text(company)||!text(title)||typeof posting!=='string'||posting.length>1800||!samePosting(posting,posting)||new URL(posting).pathname==='/')throw Error('Enter the company, role and exact HTTPS posting URL');
   job={company:company.trim(),title:title.trim(),url:posting};
   if(included===true)selected=(await loadEvidence(home)).caseStudies.find(item=>item.id===caseId);
  }
  if(included===true && !selected)throw Error('Choose the case study actually sent');
  const ledger=await store.read('application-ledger.json',[]);
  const history=await store.read('history.json',[]);
  const key=postingKey(job.url);
  if((await mailReport(store,ledger,history)).ledger.some(a=>confirmedReceipt(a)?.key===key))return {recorded:false};
  const caseStudy=selected?{id:selected.id,title:selected.title||selected.id,url:selected.url}:null;
  ledger.push({id:randomUUID(),jobId:job.id,company:job.company,title:job.title,url:job.url,postingKey:key,status:'submitted',source:'manual receipt',
   submittedAt:date,day:date,createdAt:now.toISOString(),packetDigest:packetId,caseStudy,caseStudyUse:included===null?'unknown':included?'included':'not-included',resumeSha256,
   receipt:{confirmed:true,posting:job.url,text:reference.trim(),verifiedAt:now.toISOString()}});
  await store.write('application-ledger.json',ledger);
  return {recorded:true};
 });
}
