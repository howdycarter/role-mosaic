import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {WatchStore} from '../src/watch-store.js';
import {eligibility,runWatcher} from '../src/watcher.js';
import {configureWatchQueue,drainOne} from '../src/watch-queue.js';
import {ApplicationStore,configureStandingAuthorization,digest,postingKey} from '../src/applications.js';
import {identity} from '../src/core.js';
import {jobDigest} from '../src/quality.js';
import {MosaicWorker} from '../src/worker.js';
import {fetchBoardSnapshot} from '../src/sources.js';
import {seedQuality} from './helpers/quality-fixture.js';

const source='greenhouse/example';
const search={titleLevels:['director'],titleFields:['product'],minAnnualBaseUsd:190000};
const job=n=>({source,sourceId:String(n),url:'https://job-boards.greenhouse.io/example/jobs/'+n,
  title:'Director of Product',company:'Example Studio '+n,location:'Remote US',
  description:'Annual base salary $200,000 - $250,000 USD per year',
  compensation:{min:200000,max:250000,currency:'USD',interval:'year'},seenAt:new Date().toISOString()});
const qualify=eligibility(search,[],[],new Set());
const context=now=>({now:new Date(now),zone:'UTC',signature:'fixture',qualify});

test('initial inventory, cross-board aliases, closures, failed reads and calendar-day counters',()=>{
  const db=new WatchStore(':memory:');
  try{
    const now=Date.parse('2026-01-01T23:59:00Z'),alias='greenhouse/alias';
    db.configure([source,alias].map(s=>({source:s,intervalMs:60000})));
    db.seed([job(100)]);
    for(const s of [source,alias])db.record(s,{jobs:[job(1)]},context(now));
    db.record(source,{jobs:[job(1),job(100),job(2),{...job(3),location:'London'}]},context(now+1000));
    db.record(alias,{jobs:[{...job(2),url:job(2).url+'?utm_source=other'}]},context(now+2000));
    const summary=db.summary(new Date(now+2000),'UTC');
    assert.equal(summary.newToday,2);assert.equal(summary.eligibleToday,1);assert.equal(summary.queued,1);
    const claim=db.claim('product',now+2000);
    assert.equal(claim.key,postingKey(job(2).url));assert.equal(db.claim('product',now+2001),null);
    db.finish(claim,'waiting');
    db.failure(db.allBoards().find(b=>b.source===source),now+3000,429,90000);
    db.record(alias,{jobs:[]},context(now+3000));
    assert.equal(db.claim('product',now+4000),null);
    db.record(source,{unchanged:true},context(now+60000));
    assert.equal(db.summary(new Date(now+60000),'UTC').eligibleToday,0);
    assert.equal(db.claim('product',now+60000).key,claim.key);
  }finally{db.close();}
});

test('conditional public GET preserves validators and reports provider retry time',async()=>{
  const board={type:'ashby',slug:'example',company:'Example'};
  const cached=await fetchBoardSnapshot(board,async(_url,options)=>{
    assert.equal(options.headers['If-None-Match'],'rev1');
    return new Response(null,{status:304});
  },{etag:'rev1'});
  assert.equal(cached.unchanged,true);assert.equal(cached.etag,'rev1');
  await assert.rejects(fetchBoardSnapshot(board,async()=>new Response(null,{status:429,headers:{'Retry-After':'75'}})),e=>e.retryMs===75000);
});

test('300 receipts through the guarded queue, process restart before acknowledgement and a blocked 301st application',async t=>{
  const home=await mkdtemp(path.join(os.tmpdir(),'mosaic-watch-load-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const store=new ApplicationStore(home),file=path.join(home,'posting-watch.sqlite');
  let db=new WatchStore(file);
  t.after(()=>db.close());
  const jobs=Array.from({length:301},(_,i)=>job(i+1000)).map(j=>({...j,id:identity(j),listingState:'listed'}));
  const profile={verified:true,facts:{fullName:'Example Applicant',email:'example@example.invalid'}};
  const pdf=path.join(home,'example.pdf');await writeFile(pdf,'%PDF-1.4 synthetic');
  for(const [name,data] of Object.entries({'jobs.json':jobs,'connections.json':{resume:pdf},'search.json':search,
    'history.json':[],'application-profile.json':profile,'worker.json':{enabled:true},
    'application-policy.json':{enabled:false,submissionMode:'manual',timezone:'UTC',maxPerDay:15,dailyBudgetUsd:0,verifiedProfileSha256:digest(profile)}}))await store.write(name,data);
  await assert.rejects(configureWatchQueue(home,301));
  await configureWatchQueue(home,300);
  await seedQuality(home,jobs[0],pdf);
  const exemplar=(await store.read('quality-reviews.json'))[jobs[0].id];
  await store.write('quality-reviews.json',Object.fromEntries(jobs.map(j=>[j.id,{...exemplar,jobDigest:jobDigest(j)}])));
  const submitted=new Set(),form={fields:[{id:'name',label:'Name',type:'text',required:true}],resume:{label:'Resume'},submit:{label:'Submit'}};
  const adapter={transport:'playwright',estimatedCostUsd:0,inspect:async j=>({job:j,form,description:j.description,location:j.location,titleVerified:true,tabId:j.id}),
    fill:async()=>{},verify:async()=>({ok:true}),submit:async inspection=>{
      assert.ok(!submitted.has(inspection.job.id),'duplicate final click');submitted.add(inspection.job.id);
    },confirm:async inspection=>({confirmed:true,posting:inspection.job.url,text:'Application received'})};
  const worker=new MosaicWorker({home,adapterFactory:async()=>adapter});
  const now=Date.now();
  db.configure([{source,intervalMs:3600000}]);db.record(source,{jobs:[]},context(now-5000));
  db.record(source,{jobs},context(now));
  assert.equal(await drainOne(worker,db),false);
  const resume=(await store.read('resume-registry.json')).variants.product;
  await configureStandingAuthorization({home,evidence:'Synthetic load test authorization',activate:{track:'product',resumeSha256:resume.sha256,acknowledgeAutomationRisk:true}});
  // The worker has saved the receipt, but the queue process dies before acknowledging the lease.
  const abandoned=db.claim('product',now);
  assert.equal((await worker.cycle({watchClaim:abandoned,discover:false})).watchResult,'confirmed');
  db.close();db=new WatchStore(file);
  const restart=now+16*60000;
  for(let i=0;i<301;i++)assert.equal(await drainOne(worker,db,restart),true);
  assert.equal(submitted.size,300);
  assert.equal((await store.read('application-ledger.json')).filter(a=>a.status==='submitted'&&a.receipt?.confirmed).length,300);
  assert.equal(db.summary(new Date(restart),'UTC').states.confirmed,300);
});


test('a slow board does not delay another board or lose its cache on restart',async t=>{
  const home=await mkdtemp(path.join(os.tmpdir(),'mosaic-board-watch-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const store=new ApplicationStore(home);
  await store.write('search.json',search);
  await store.write('connections.json',{boards:[{type:'greenhouse',slug:'slow',company:'Slow'},{type:'ashby',slug:'fast',company:'Fast'}]});
  let stop=false,release;
  const blocker=new Promise(resolve=>{release=resolve;});
  const run=runWatcher(home,{stop:()=>stop,fetcher:async url=>{
    if(String(url).includes('greenhouse'))await blocker;
    return new Response(JSON.stringify({jobs:[]}),{headers:{etag:'fixture'}});
  }});
  let db;
  try{
    for(let i=0;i<100;i++){
      await new Promise(resolve=>setTimeout(resolve,20));
      try{db??=new WatchStore(path.join(home,'posting-watch.sqlite'));}catch{continue;}
      if(db.allBoards().find(b=>b.source==='ashby/fast')?.success)break;
    }
    const boards=db.allBoards();
    assert.equal(boards.find(b=>b.source==='ashby/fast').etag,'fixture');
    assert.equal(boards.find(b=>b.source==='greenhouse/slow').success,0);
  }finally{stop=true;release();await run;db?.close();}
});
