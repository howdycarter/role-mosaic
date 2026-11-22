import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ApplicationStore, approveResume, configureStandingAuthorization, digest,
  prepareApplications, runApplications } from '../src/applications.js';
import { seedQuality } from './helpers/quality-fixture.js';
import {configureApplicationBatch,cancelApplicationBatch} from '../src/application-batch.js';
import {runFiniteApplicationBatch} from '../src/application-batch-runner.js';

const before = '2026-11-10T05:59:59.000Z';
const after = '2026-11-10T06:00:01.000Z';

async function midnightFixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'mosaic-quota-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ApplicationStore(home);
  const clock = { time: before };
  const now = () => new Date(clock.time);
  const job = { id: 'test', company: 'Example Studio', title: 'Director of Product',
    location: 'Remote US', url: 'https://job-boards.greenhouse.io/example/jobs/301',
    compensation: { min: 200000, currency: 'USD', interval: 'year' } };
  const profile = { verified: true, facts: { fullName: 'Example Person', email: 'test@example.invalid' } };
  const resume = path.join(home, 'sample.pdf');
  await writeFile(resume, '%PDF-1.4 synthetic');
  await store.write('jobs.json', [job]);
  await store.write('connections.json', { resume });
  await store.write('application-profile.json', profile);
  await store.write('history.json', []);
  await store.write('search.json', { titleLevels: ['director'], titleFields: ['product'], minAnnualBaseUsd: 190000 });
  await store.write('application-policy.json', { enabled: true, submissionMode: 'automatic', maxPerDay: 1,
    dailyBudgetUsd: 1, timezone: 'America/Chicago', resumeApprovalPath: 'resume-approval.json',
    verifiedProfileSha256: digest(profile), automationRiskAcknowledged: true });
  await approveResume({ home, confirm: 'reviewed', now });
  await seedQuality(home, job, resume);
  await configureStandingAuthorization({ home, evidence: 'Synthetic standing authorization', now });
  const form = { fields: [{ id: 'name', label: 'Name', type: 'text', required: true }],
    resume: { label: 'Resume' }, submit: { label: 'Submit application' } };
  const dispatches = [];
  const adapter = { transport: 'playwright', estimatedCostUsd: 0,
    inspect: async () => ({ job, form, location: job.location, titleVerified: true, tabId: 'test-tab',
      description: 'Annual base salary $200,000 - $250,000 USD per year' }),
    fill: async () => {}, verify: async () => ({ ok: true }),
    submit: async () => dispatches.push((await store.read('application-ledger.json')).at(-1)),
    confirm: async () => ({ confirmed: true, posting: job.url, text: 'Application received' }) };
  const plan = await prepareApplications({ home, adapter, now });
  assert.equal(plan.packets.length, 1, JSON.stringify(plan.held));
  const run = async (resumeAttemptId, shouldContinue) => (await runApplications({ home, adapter, now, resumeAttemptId, shouldContinue }))[0];
  return { clock, store, run, adapter, dispatches, home, job };
}

async function authorizeBatch(f,extra={}){
 const job={id:f.job.id,url:f.job.url,track:'product'};
 return configureApplicationBatch({home:f.home,jobs:[job],confirm:'apply-once-to-exact-shortlist-without-daily-count',
  evidence:'Synthetic authorization for this single role with the explicit count exception.',...extra});
}

test('finite shortlist dispatches its exact role once beyond the daily count without changing the ordinary policy',async t=>{
 const f=await midnightFixture(t),policy=await f.store.read('application-policy.json');
 // Fill the ordinary daily capacity with an unrelated real-shaped synthetic ledger entry.
 await f.store.write('application-ledger.json',[{id:'other',postingKey:'greenhouse:777',status:'submitted',day:'2026-11-09',finalActionAt:before}]);
 assert.equal((await f.run()).status,'daily_limit');
 const {id}=await authorizeBatch(f),batch={id,jobId:f.job.id};
 const plan=await prepareApplications({home:f.home,jobIds:[f.job.id],batch,adapter:f.adapter,now:()=>new Date(before)});
 assert.equal(plan.packets.length,1);
 assert.deepEqual(await runApplications({home:f.home,adapter:f.adapter,packetIds:[plan.packets[0].id]}),[]);
 await assert.rejects(prepareApplications({home:f.home,batch,jobIds:['other'],adapter:f.adapter}),/one exact/);
 const first=await runApplications({home:f.home,batch,packetIds:[plan.packets[0].id],adapter:f.adapter,now:()=>new Date(before)});
 assert.equal(first[0].status,'submitted');
 assert.equal(first[0].authorization.grantId,id);
 assert.equal(f.dispatches.length,1);
 const second=await runFiniteApplicationBatch({home:f.home,id,adapterFactory:()=>{throw Error('unexpected browser');}});
 assert.equal(second.results[f.job.id].confirmed,true);
 assert.deepEqual(await f.store.read('application-policy.json'),policy);
});

test('finite shortlist rechecks employer caps, approval and revocation at the final commitment',async t=>{
 for(const change of ['employer-cap','revoke','budget','expiry','unapproved'])await t.test(change,async t=>{
  const f=await midnightFixture(t),at=()=>new Date(f.clock.time);
  const {id}=await authorizeBatch(f,{now:at,expiresAt:after,
   employerLimits:[{company:f.job.company,max:1,days:30,source:'https://example.invalid/terms'}]});
  const batch={id,jobId:f.job.id};
  if(change==='unapproved'){
   const registry=await f.store.read('resume-registry.json');delete registry.variants.product.approvalPath;await f.store.write('resume-registry.json',registry);
   await assert.rejects(prepareApplications({home:f.home,batch,jobIds:[f.job.id],adapter:f.adapter,now:at}),/requires approval/);
   return;
  }
  const plan=await prepareApplications({home:f.home,batch,jobIds:[f.job.id],adapter:f.adapter,now:at});
  f.adapter.captureVerificationCheckpoint=async()=>{
   if(change==='revoke')await cancelApplicationBatch({home:f.home,id});
   if(change==='expiry')f.clock.time=after;
   if(change==='budget'){const p=await f.store.read('application-policy.json');p.dailyBudgetUsd++;await f.store.write('application-policy.json',p);}
   if(change==='employer-cap')await f.store.write('history.json',[{company:f.job.company,role:'A different role',posting:'https://example.invalid/role',status:'submitted',date:'2026-11-09'}]);
  };
  const [held]=await runApplications({home:f.home,batch,packetIds:[plan.packets[0].id],adapter:f.adapter,now:at});
  assert.equal(held.status,'held');assert.equal(held.finalActionAt,undefined);assert.equal(f.dispatches.length,0);
 });
});

test('one-shot runner classifies unsupported destinations and dispatches its eligible member through normal native checks',async t=>{
 const f=await midnightFixture(t);
 const unsupported={...f.job,id:'external',url:'https://example.invalid/custom-form',company:'Other Studio'};
 const unselected={...f.job,id:'not-listed',url:'https://job-boards.greenhouse.io/example/jobs/302'};
 await f.store.write('jobs.json',[unsupported,f.job,unselected]);
 const jobs=[f.job,unsupported].map(({id,url})=>({id,url,track:'product'}));
 const {id}=await authorizeBatch(f,{jobs});
 const result=await runFiniteApplicationBatch({home:f.home,id,adapterFactory:()=>f.adapter});
 assert.equal(result.results.test.confirmed,true);assert.equal(result.results.external.status,'unsupported_employer_form');
 assert.deepEqual(Object.keys(result.results).sort(),['external','test']);assert.equal(f.dispatches.length,1);
 assert.equal((await f.store.read('application-ledger.json'))[0].authorization.batchId,id);
 await assert.rejects(runFiniteApplicationBatch({home:f.home,id,jobIds:[unselected.id],adapterFactory:()=>f.adapter}),/Unrecognized/);
});

test('a draft crossing Chicago midnight reserves the new submission day before dispatch', async t => {
  const { clock, store, adapter, run, dispatches } = await midnightFixture(t);
  adapter.captureVerificationCheckpoint = async () => { clock.time = after; };
  const result = await run();
  assert.equal(result.status, 'submitted');
  assert.equal(dispatches.length, 1);
  assert.deepEqual([dispatches[0].status, dispatches[0].day, dispatches[0].finalActionAt],
    ['submission_unknown', '2026-11-10', after]);
  assert.equal((await store.read('application-ledger.json'))[0].costDay, '2026-11-09');
});

test('an existing or resumed draft holds when the new day is already full', async t => {
  for (const resumed of [false, true]) await t.test(resumed ? 'resumed' : 'new', async t => {
    const { clock, store, adapter, run, dispatches } = await midnightFixture(t);
    // Historical entries with only a day field must still reserve capacity.
    await store.write('application-ledger.json', [{ id: 'earlier', status: 'submission_unknown', day: '2026-11-10' }]);
    let attemptId;
    if (resumed) {
      adapter.verify = async () => ({ ok: false, reason: 'Synthetic readback hold' });
      attemptId = (await run()).id;
      adapter.verify = async () => ({ ok: true });
    }
    adapter.captureVerificationCheckpoint = async () => { clock.time = after; };
    const held = await run(attemptId);
    assert.equal(held.status, 'held');
    assert.match(held.reason, /daily submission limit/i);
    assert.equal(held.finalActionAt, undefined);
    if (resumed) assert.equal(held.id, attemptId);
    assert.equal((await store.read('application-ledger.json')).length, 2);
    assert.deepEqual(dispatches, []);
  });
});

test('the final reservation uses current imported receipts even on the same day', async t => {
  const { store, adapter, run, dispatches } = await midnightFixture(t);
  await store.write('application-ledger.json', [{ day: '2026-11-08', status: 'submitted' }]);
  adapter.captureVerificationCheckpoint = () => store.write('history.json', [
    { company: 'Other employer', role: 'Other opening', status: 'submitted', date: '2026-11-09' }
  ]);
  assert.equal((await run()).status, 'held');
  assert.deepEqual(dispatches, []);
});

test('a recorded final action takes precedence over a historical attempt creation day', async t => {
  const { clock, store, run, dispatches } = await midnightFixture(t);
  clock.time = after;
  await store.write('application-ledger.json', [{ id: 'older', day: '2026-11-09', status: 'submitted',
    finalActionAt: after, createdAt: before }]);
  assert.equal((await run()).status, 'daily_limit');
  assert.deepEqual(dispatches, []);
});

test('a campaign that ends during the final checkpoint leaves the draft held', async t => {
  const { clock, adapter, run, dispatches } = await midnightFixture(t);
  adapter.captureVerificationCheckpoint = async () => { clock.time = after; };
  const result = await run(undefined, () => clock.time === before);
  assert.equal(result.status, 'held');
  assert.equal(result.finalActionAt, undefined);
  assert.deepEqual(dispatches, []);
});

test('a reviewed IC specialization belongs to the exact finite grant and never replaces the normal policy',async t=>{
 const {inboxRoleReview,saveInboxRoleReview}=await import('../src/inbox-role-review.js');
 const {individualContributorReviewed}=await import('../src/applications.js');
 const {batchPolicyFor}=await import('../src/application-batch.js');
 const f=await midnightFixture(t);
 const job={...f.job,id:'staff',title:'Staff Product Engineer',description:'Requirements\nSynthetic project delivery.'};
 await f.store.write('jobs.json',[job]);await f.store.write('quality-reviews.json',{});
 const {id:batchId}=await authorizeBatch(f,{jobs:[{id:job.id,url:job.url,track:'engineering'}]});
 const initial=await runFiniteApplicationBatch({home:f.home,id:batchId,adapterFactory:()=>{throw Error('unexpected browser');}});
 assert.equal(initial.results[job.id].status,'role_evidence_required');
 await f.store.write('finite-application-batch-results.json',{id:batchId,results:{[job.id]:{status:'preflight_hold',reason:'Privacy choice required'}}});
 await assert.rejects(inboxRoleReview(f.store,job.id,{batchId}),/no longer has an open evidence review/);
 await f.store.write('finite-application-batch-results.json',{id:batchId,results:{[job.id]:{status:'preflight_hold',reason:'Individual-contributor specialization requires review'}}});
 const options={batchId},view=await inboxRoleReview(f.store,job.id,options);
 assert.ok(view.canReviewIC&&view.needsIC);
 const data={jobId:job.id,revision:view.revision,confirm:true,reviewer:'Local synthetic review',approveIC:true,
  requirements:[{text:'Synthetic project delivery.',status:'supported',evidenceIds:['synthetic-fact']}],
  icEvidence:'The linked source documents the required project delivery.',icFactIds:['synthetic-fact']};
 const base=await f.store.read('application-policy.json');
 await assert.rejects(saveInboxRoleReview(f.store,{...data,icFactIds:['fake']},options),/Specialization review/);
 assert.equal((await saveInboxRoleReview(f.store,data,options)).ready,true);
 const persisted=await f.store.read('application-policy.json'),{individualContributorReviews,...rest}=persisted;
 assert.deepEqual(rest,base);
 const effective=await batchPolicyFor(f.store,{id:batchId,jobId:job.id},job,new Date(),{transport:'playwright'});
 assert.ok(individualContributorReviewed(job,effective));
 assert.equal(individualContributorReviewed(job,persisted),false);
 await cancelApplicationBatch({home:f.home,id:batchId});
 await assert.rejects(inboxRoleReview(f.store,job.id,options),/inactive/);
});
