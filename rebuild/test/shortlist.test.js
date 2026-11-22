import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectShortlistPosting, researchShortlist } from '../src/shortlist.js';

const search = { titleLevels: ['director'], titleFields: ['engineering'], localCities: [], minAnnualBaseUsd: 150000 };
const job = { id: '1', title: 'Director of Engineering', company: 'Example', status: 'new', location: 'Remote US',
  url: 'https://job-boards.greenhouse.io/example/jobs/123', listingState: 'listed' };
const pay = { min: 160000, max: 200000, currency: 'USD', interval: 'year' };

test('shortlist verifies salary-only holds and never researches a known or no-longer-listed posting', async () => {
  const fresh = { ...job, id: '2', url: job.url.replace('123', '456') };
  const jobs = [job, fresh, { ...job, id: '3', listingState: 'unlisted' }];
  const calls = [];
  const results = await researchShortlist({ jobs, search, history: [], ledger: [{ url: job.url, status: 'submission_unknown' }],
    track: 'engineering', inspect: async j => {
      calls.push(j.id);
      return { posting: j.url, title: j.title, location: j.location, compensation: pay };
    } });
  assert.deepEqual(calls, ['2']);
  assert.equal(results.results[0].passesLiveSearchRules, true);
  assert.equal(jobs[1].compensation, undefined);
  const changed = await researchShortlist({ jobs: [job], search, history: [], ledger: [],
    track: 'engineering', inspect: async () => ({ posting: job.url, title: 'Different role' }) });
  assert.match(changed.results[0].review[0], /need verification/);
});

test('employer-hosted posting must be linked by the same official Greenhouse requisition', async () => {
  const local = { ...job, source: 'greenhouse/example', sourceId: '123', url: 'https://example.invalid/careers?gh_jid=123' };
  const fetcher = posting => async url => {
    assert.equal(url, 'https://boards-api.greenhouse.io/v1/boards/example/jobs/123?pay_transparency=true');
    return Response.json({ id: 123, absolute_url: posting, title: local.title, location: { name: local.location } });
  };
  assert.equal((await inspectShortlistPosting(local, fetcher(local.url))).posting, local.url);
  assert.equal((await inspectShortlistPosting(local, fetcher(local.url.replace('https:', 'http:')))).posting, local.url);
  assert.equal(await inspectShortlistPosting(local, fetcher('https://other.invalid/?gh_jid=123')), null);
});

test('an older generic Ashby location is rechecked against the same employer posting, country and hiring text', async () => {
  const description = 'Open to hiring remote across the US — we also have offices in several cities.';
  const url = 'https://jobs.ashbyhq.com/example/123';
  const cached = {...job, url, location:'Remote', description};
  const posting = {id:'123',jobUrl:url,title:job.title,location:'Remote',isRemote:true,workplaceType:'Remote',
    address:{postalAddress:{addressCountry:'United States'}}, descriptionPlain:description,
    compensation:{compensationTiers:[{components:[{compensationType:'Salary',interval:'1 YEAR',currencyCode:'USD',minValue:160000,maxValue:200000}]}]}};
  async function check(change, cachedChange = {}) {
    return researchShortlist({jobs:[{...cached,...cachedChange}],search,history:[],ledger:[],track:'engineering',
      inspect:j=>inspectShortlistPosting(j,async resource=>{
        assert.equal(resource,'https://api.ashbyhq.com/posting-api/job-board/example?includeCompensation=true');
        return Response.json({jobs:[{...posting,...change}]});
      })});
  }
  assert.equal((await check({})).results[0].passesLiveSearchRules,true);
  for (const change of [
    {address:{}}, {address:{postalAddress:{addressCountry:'Canada'}}},
    {address:{postalAddress:{addressCountry:'US',addressRegion:'California'}}},
    {isRemote:false}, {workplaceType:'Hybrid'}, {workplaceType:'OnSite'},
    {descriptionPlain:'We sell to remote customers across the US.'},
    {descriptionPlain:'We are not open to hiring remote across the US.'},
    {descriptionPlain:description+' Candidates must be located in Oregon.'},
    {descriptionPlain:description+' We are only able to hire in the following states.'},
  ]) assert.equal((await check(change)).results[0].passesLiveSearchRules,false,JSON.stringify(change));
  assert.equal((await check({}, {description:'Corporate offices across the US.'})).checked,0);
  assert.equal((await check({title:'A different opening'})).results[0].passesLiveSearchRules,undefined);
});
