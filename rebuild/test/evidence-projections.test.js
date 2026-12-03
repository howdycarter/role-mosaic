import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {evidenceForTrack,makeEvidenceProjection,loadEvidence,qualityDigest,selectCaseStudy} from '../src/quality.js';
import {makeRoleReview} from '../src/packets.js';
import {reviewWithEvidence} from '../src/evidence-review.js';

test('a track can use only selected verified claims and intact cases without expiring other tracks',async t=>{
  const home=await mkdtemp(path.join(os.tmpdir(),'mosaic-track-projection-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const file=path.join(home,'evidence-projection-engineering.json');
  const makeFact=(id,tracks,capabilities)=>({id,tracks,capabilities,sourceId:'proof',verified:true,text:id,quote:id});
  const facts=[makeFact('design product and FDE delivery',['product','design','fde'],[]),
    makeFact('implemented test fixtures',['fde'],['evaluation-tooling']),makeFact('built a test isolation control',['fde'],[]),
    makeFact('unselected feature',['fde'],['production-llm-monitoring'])];
  const cases=[{id:'core',url:'https://example.invalid/core',tracks:['product','design','fde'],evidenceIds:[facts[0].id]},
    {id:'demo',url:'https://example.invalid/demo',tracks:['fde'],evidenceIds:[facts[1].id,facts[2].id]}];
  const text=facts.map(f=>f.text).join('\n');
  const source=path.join(home,'proof.txt'),baseFile=path.join(home,'career-evidence.json');
  const data={sources:[{id:'proof',path:'proof.txt',sha256:qualityDigest(text)}],facts,caseStudies:cases};
  await writeFile(source,text);await writeFile(baseFile,JSON.stringify(data));
  const baseline=await loadEvidence(home);
  const titles={fde:'Senior FDE',product:'Director of Product',design:'Director of Design',engineering:'Director of Engineering'};
  const jobs={},resumes={},reviews={};
  for(const [track,title] of Object.entries(titles)){
    jobs[track]={id:track,title,url:'https://example.invalid/'+track,description:'Requirements\nProject delivery.'};
    resumes[track]={track,status:'approved',sha256:track};
    reviews[track]=makeRoleReview(jobs[track],baseline,resumes[track],'Synthetic reviewer',[{text:'Project delivery.',status:'supported',evidenceIds:[track==='engineering'?facts[1].id:facts[0].id]}]);
  }
  const ids=cases[1].evidenceIds;
  assert.throws(()=>makeEvidenceProjection(baseline,'engineering',[ids[0]],['demo']),/every verified fact/);
  assert.throws(()=>makeEvidenceProjection(baseline,'engineering',[...ids,'invented'],['demo']),/missing/);
  const selection=makeEvidenceProjection(baseline,'engineering',ids,['demo']);
  // A separately imported portfolio can supply the case used by the application worker.
  await writeFile(baseFile,JSON.stringify({...data,caseStudies:[cases[0]]}));
  await writeFile(path.join(home,'portfolio-evidence.json'),JSON.stringify({caseStudies:[cases[1]]}));
  await writeFile(file,JSON.stringify(selection));
  const loaded=await loadEvidence(home),engineering=evidenceForTrack(loaded,'engineering');
  assert.equal(loaded.digest,baseline.digest);
  for(const track of ['fde','product','design']){
    assert.equal(evidenceForTrack(loaded,track).digest,baseline.digest);
    assert.deepEqual(reviewWithEvidence(jobs[track],loaded,resumes[track],reviews),reviewWithEvidence(jobs[track],baseline,resumes[track],reviews));
    assert.equal(reviewWithEvidence(jobs[track],loaded,resumes[track],reviews).assessment.ready,true);
  }
  assert.notEqual(engineering.digest,baseline.digest);
  assert.equal(selectCaseStudy(jobs.engineering,baseline),null);
  assert.equal(selectCaseStudy(jobs.engineering,loaded).id,'demo');
  assert.deepEqual(engineering.facts.filter(f=>f.tracks.includes('engineering')).map(f=>f.id),ids);
  assert.deepEqual(engineering.facts[1].capabilities,facts[1].capabilities);
  assert.equal(engineering.facts[1].text,facts[1].quote);
  assert.deepEqual(engineering.caseStudies.filter(c=>c.tracks.includes('engineering')).map(c=>c.id),['demo']);
  assert.equal(reviewWithEvidence(jobs.engineering,loaded,resumes.engineering,reviews).assessment.ready,false);
  reviews.engineering=makeRoleReview(jobs.engineering,loaded,resumes.engineering,'Synthetic reviewer',reviews.engineering.requirements);
  assert.equal(reviewWithEvidence(jobs.engineering,loaded,resumes.engineering,reviews).assessment.ready,true);
  const production={...jobs.engineering,description:'Requirements\nProduction LLM experience with evaluations.'};
  assert.ok(reviewWithEvidence(production,loaded,resumes.engineering,reviews).assessment.missingRequirements.length);
  for(const invalid of [JSON.stringify({...selection,selectionSha256:'bogus'}),'{']){
    await writeFile(file,invalid);
    const broken=await loadEvidence(home);
    assert.equal(evidenceForTrack(broken,'fde').digest,baseline.digest);
    assert.ok(evidenceForTrack(broken,'engineering').projectionError);
    assert.equal(reviewWithEvidence(jobs.engineering,broken,resumes.engineering,reviews).assessment.ready,false);
  }
  await writeFile(file,JSON.stringify(selection));
  await writeFile(source,text+'\nnew edition');data.sources[0].sha256=qualityDigest(text+'\nnew edition');
  await writeFile(baseFile,JSON.stringify({...data,caseStudies:[cases[0]]}));
  assert.ok(evidenceForTrack(await loadEvidence(home),'engineering').projectionError);
  await writeFile(source,'unverified');
  assert.equal(evidenceForTrack(await loadEvidence(home),'engineering').caseStudies.length,0);
});

test('independent track additions verify source bytes and quote text and cannot inject records into other tracks',async t=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'mosaic-supplement-'));t.after(()=>rm(home,{recursive:true,force:true}));
 const file=path.join(home,'track-evidence-engineering.json'),proof='I changed a synthetic rendering test.';
 await writeFile(path.join(home,'engineering.txt'),proof);
 const baseline=await loadEvidence(home),fact={id:'local-check',sourceId:'engineering-local',tracks:['engineering'],capabilities:['test'],quote:proof,text:proof,verified:true};
 const bundle={sources:[{id:'engineering-local',path:'engineering.txt',sha256:qualityDigest(proof)}],facts:[fact]};
 await writeFile(file,JSON.stringify(bundle));
 const loaded=await loadEvidence(home),engineering=evidenceForTrack(loaded,'engineering');
 assert.deepEqual(engineering.facts,[fact]);assert.equal(evidenceForTrack(loaded,'product').digest,baseline.digest);assert.equal(loaded.facts.length,0);
 for(const altered of [{...bundle,facts:[{...fact,tracks:['product']}]},{...bundle,facts:[{...fact,text:'invented'}]},
  {...bundle,caseStudies:[{id:'not-allowed'}]},{...bundle,sources:[...bundle.sources,...bundle.sources]}]){
  await writeFile(file,JSON.stringify(altered));const result=await loadEvidence(home);
  assert.ok(evidenceForTrack(result,'engineering').projectionError);assert.deepEqual(result.facts,[]);
 }
 await writeFile(file,JSON.stringify(bundle));await writeFile(path.join(home,'engineering.txt'),'changed');
 assert.ok(evidenceForTrack(await loadEvidence(home),'engineering').projectionError);
});
