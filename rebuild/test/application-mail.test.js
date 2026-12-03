import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {ApplicationStore,postingKey} from '../src/applications.js';
import {assessMail,targets,receiveBatch,mailReport} from '../src/application-mail.js';
import {summarizeOutcomes,recordOutcome} from '../src/outcomes.js';

const a={id:'attempt',company:'Example Labs',title:'Director of Design',url:'https://job-boards.greenhouse.io/example/jobs/123456',status:'submission_unknown',createdAt:'2026-04-04T13:00:00Z'};
const t=targets([a],[]);
const m={id:'abcdef0123456',thread:'fedcba0123456',authenticated:true,recipient:true,domain:'us.greenhouse-mail.io',from:'Hiring Team',date:'2026-04-05',subject:'Your application to Example Labs',text:'We received your application for our Director of Design role at Example Labs.'};
test('matches the employer, complete role title, date, recipient and authenticated sender',()=>{
 assert.equal(assessMail(m,t).receipt,true);
 for(const edit of [{authenticated:false},{recipient:false},{date:'2026-04-03'},{domain:'greenhouse-mail.io.fake.example'}])assert.equal(assessMail({...m,...edit},t)?.key,undefined);
 for(const title of ['Senior Director of Design','Director of Design Systems']){
  assert.equal(assessMail({...m,text:m.text.replace(a.title,title)},t)?.key,undefined);
 }
 assert.equal(assessMail({...m,text:'Thank you for applying.'},t).review,true);
 assert.equal(assessMail(m,t,[{company:a.company,role:a.title,posting:a.url.replace('123456','123457')}]).review,true);
});
test('only explicit milestones qualify, independent of invitation, offer and acceptance',()=>{
 for(const [stage,phrase] of [
  ['interview-invite',"We'd like to invite you to a technical interview."],
  ['interview','Thank you for interviewing with our team.'],
  ['offer','We are pleased to offer you the position.'],
  ['hired','Thank you for accepting our offer.'],
  ['rejected',"We've decided not to move forward with your application."]]){
  const result=assessMail({...m,text:'Regarding the Director of Design role at Example Labs. '+phrase},t);
  assert.deepEqual(result.stages,[stage]);
 }
 const conditional=assessMail({...m,text:m.text+' If selected, we would like to schedule an interview.'},t);
 assert.deepEqual(conditional.stages,[]);
 const bundled=assessMail({...m,subject:'Re: Your application to Example Labs',text:"We'd like to schedule an interview."},t,[],[{key:t[0].key,thread:m.thread,domain:m.domain,date:m.date}]);
 assert.equal(bundled.review,true);
});
test('replaying a backfill retains evidence and makes manual follow-up available without changing submission state',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'mosaic-mail-'));
 try{
  const store=new ApplicationStore(dir);await store.write('application-ledger.json',[a]);
  const batch=[m,{...m,id:'abc123456789',date:'2026-04-06',text:'Regarding the Director of Design role at Example Labs. Your interview is scheduled.'}];
  await receiveBatch(store,batch,{});await receiveBatch(store,batch,{});
  const report=await mailReport(store,[a],[]);
  const o=summarizeOutcomes(report.ledger,report.events,{now:new Date('2026-04-10T00:00:00Z')});
  assert.equal(o.confirmed,1);assert.equal(o.unresolved,0);assert.equal(o.observed['interview-invite'],1);assert.equal(report.events.length,1);
  assert.deepEqual(await store.read('application-ledger.json'),[a]);
  assert.equal((await recordOutcome(dir,{attempt:'mail:'+postingKey(a.url),stage:'interview',date:'2026-04-07',reference:'Calendar event'},new Date('2026-04-08'))).recorded,true);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('same title on two employer listings preserves role evidence without assigning a requisition',()=>{
 const jobs=targets([a],[],{catalog:{'example labs|director of design':[postingKey(a.url),'greenhouse:987654']}});
 assert.equal(assessMail(m,jobs).key,'role:example labs/director of design');
 assert.equal(assessMail({...m,text:m.text+' '+a.url},jobs).key,postingKey(a.url));
});
test('role-only employer interview confirmations are visible without a made-up posting URL',async()=>{
 const role={company:'Example Labs',title:'Director of Design',domains:['example.test'],since:'2026-04-01'};
 const cfg={roleOnly:[role]};
 const reply={...m,from:'Recruiter',domain:'example.test',subject:'Example Labs - Interview Confirmation - Director of Design',text:"I am pleased to confirm your interview with us."};
 const found=assessMail(reply,targets([],[],cfg));
 assert.equal(found.key,'role:example labs/director of design');
 const store={read:async(n,f)=>({'application-mail-config.json':cfg,'application-email.json':{matches:[found]}}[n]||f)};
 const report=await mailReport(store,[],[]);
 assert.equal(report.ledger.length,0);
 assert.equal(report.mail.roleOnly[0].timeline[0].stage,'interview-invite');
});
test('a documented earlier recruiting contact stays outside the conversion cohort',async()=>{
 const k=postingKey(a.url), archived={...a,id:'archive:'+k,status:'submitted',submittedAt:'2026-04-07',receipt:{confirmed:true,text:'Verified original receipt',posting:a.url}};
 const cfg={priorContact:{[k]:{since:'2026-04-01'}}};
 const contact=assessMail({...m,text:'Regarding the Director of Design role at Example Labs. Your interview is scheduled.'},targets([archived],[],cfg));
 const store={read:async(n,f)=>({'application-mail-config.json':cfg,'application-mail-archive.json':[archived],'application-email.json':{matches:[contact]}}[n]||f)};
 const report=await mailReport(store,[],[]);
 assert.equal(report.events[0].attribution,'prior-contact');
 assert.equal(summarizeOutcomes(report.ledger,report.events,{now:new Date('2026-06-01')}).priorContact,1);
 assert.deepEqual(assessMail({...m,subject:'Re: Interview Confirmation - Director of Design',text:'Your interview at Example Labs has been cancelled.'},t)?.stages||[],[]);
});

test('reviewed receipts, role evidence and unresolved reasons survive an inbox backfill',async()=>{
 const {applyMailReview}=await import('../src/mail-review.js');
 const dir=await mkdtemp(path.join(tmpdir(),'mosaic-reviewed-'));
 try {
  const store=new ApplicationStore(dir);
  const messages=['fedcba001','fedcba002','fedcba003'].map(id=>({...m,id,text:'Thank you for applying.'}));
  const original={matches:[],review:messages.map(({id,date})=>({id,date,companies:[a.company],reason:'Posting needs review'}))};
  await store.write('application-email.json',original);
  const decisions=messages.map(({id,thread,date,domain})=>({id,thread,date,domain,queueCompany:a.company,company:a.company,title:a.title,scope:'posting',url:a.url,receipt:true,stages:[],reason:'Archived posting receipt and sender match.'}));
  const [exact,role,ambiguous]=decisions;
  Object.assign(role,{scope:'role',stages:['rejected']});delete role.url;
  Object.assign(ambiguous,{scope:'unresolved',receipt:false,reason:'Two openings share the receipt subject.'});delete ambiguous.url;
  const input={decisions,postings:[{company:a.company,title:a.title,url:a.url,date:m.date,receiptId:exact.id}]};
  assert.deepEqual(await applyMailReview(store,input,{preview:true}),{reviewed:3,open:1});
  assert.deepEqual(await store.read('application-email.json'),original);
  await assert.rejects(applyMailReview(store,{...input,decisions:[exact,{...role,id:'bad'},ambiguous]}));
  await assert.rejects(applyMailReview(store,{decisions:[exact]}),/known application/);
  assert.deepEqual(await store.read('application-email.json'),original);
  await applyMailReview(store,input);
  const saved=await store.read('application-email.json');
  await applyMailReview(store,input);
  assert.deepEqual(await store.read('application-email.json'),saved);
  await receiveBatch(store,messages,{});
  const report=await mailReport(store,[],[]);
  assert.equal(report.mail.reviewed.length,3);
  assert.equal(report.mail.review.length,0);
  assert.equal(report.mail.awaitingEvidence.length,1);
  assert.equal(report.mail.awaitingEvidence[0].reason,ambiguous.reason);
  assert.equal(report.mail.roleOnly[0].timeline[0].stage,'rejected');
  assert.equal(summarizeOutcomes(report.ledger,report.events).confirmed,1);
  assert.deepEqual(await store.read('application-ledger.json',[]),[]);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('an uncertain posting keeps its checked reason until a receipt confirms it',async()=>{
 const {applyMailReview}=await import('../src/mail-review.js');
 const dir=await mkdtemp(path.join(tmpdir(),'mosaic-uncertain-'));
 try{
  const store=new ApplicationStore(dir);
  await store.write('application-ledger.json',[a]);
  const check={url:a.url,date:m.date,reason:'The employer email identifies two locations under this title.'};
  await applyMailReview(store,{uncertainChecks:[check]});
  const report=await mailReport(store,[a],[]);
  assert.equal(report.mail.unresolved[0].reason,check.reason);
  assert.equal(report.mail.unresolved[0].checkedOn,m.date);
  await receiveBatch(store,[m],{});
  assert.deepEqual((await mailReport(store,[a],[])).mail.unresolved,[]);
  await assert.rejects(applyMailReview(store,{uncertainChecks:[check]}),/outside the uncertain list/);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('a later employer receipt preserves sent materials for one verified dispatch',async()=>{
 const sentCases=[{title:'Case A',url:'https://example.test/a'},{title:'Case B',url:'https://example.test/b'}];
 const sent={...a,source:'external application record',finalActionAt:'2026-04-04T13:00:00Z',sentGmailId:'abcdef0000001',caseStudyUse:'included',sentCases};
 const receipt={id:m.id,key:postingKey(a.url),date:'2026-04-04',receivedAt:'2026-04-04T13:01:00Z',receipt:true,stages:[]};
 const store={read:async(name,fallback)=>({
   'application-material-records.json':{external:[sent]},
   'application-email.json':{matches:[receipt]}
 }[name]??fallback)};
 const report=await mailReport(store,[],[]);
 const summary=summarizeOutcomes(report.ledger,report.events);
 assert.equal(summary.confirmed,1);
 assert.deepEqual(summary.applications[0].sentCases,sentCases);
 assert.equal(summary.byCaseStudy[0].label,'Case A + Case B');
 assert.equal(summary.byCaseStudy[0].applications,1);
 const ambiguous=await mailReport(store,[{...sent,id:'another-attempt'}],[]);
 assert.equal(summarizeOutcomes(ambiguous.ledger,[]).applications[0].caseStudyUse,'unknown');
 receipt.receivedAt='2026-04-04T12:59:59Z';
 const early=await mailReport(store,[],[]);
 assert.equal(summarizeOutcomes(early.ledger,[]).applications[0].caseStudyUse,'unknown');
});
test('a historical website field supplies homepage evidence without assigning a case',async()=>{
 const archived={...a,id:'archive:one',resumeSha256:'matching-hash',status:'submitted',submittedAt:m.date,receipt:{confirmed:true,text:'Receipt',posting:a.url}};
 const historical={one:{url:a.url,resumeSha256:'matching-hash',homepageField:true,resumeHomepage:true}};
 const store={read:async(name,fallback)=>({'application-mail-archive.json':[archived],'application-material-records.json':{historical}}[name]??fallback)};
 const lookup=async()=>summarizeOutcomes((await mailReport(store,[],[])).ledger,[]).applications[0];
 assert.equal((await lookup()).homepageField,true);assert.equal((await lookup()).caseStudyUse,'unknown');
 historical.one.resumeSha256='different-hash';assert.equal((await lookup()).homepageField,undefined);
});
