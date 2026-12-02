import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ApplicationStore, digest, fillPlan } from '../src/applications.js';
import { selectCaseStudy } from '../src/quality.js';
import { recordManualReceipt, recordOutcome, reportingLedger, summarizeOutcomes } from '../src/outcomes.js';

const base='https://example.invalid';
const sample=(id,terms,defaults=[])=>({id,title:id,url:base+'/'+id,tracks:['fde'],evidenceIds:['fact'],keywords:terms,defaultTracks:defaults});
const evidence={facts:[{id:'fact',tracks:['fde']}],caseStudies:[sample('operations',['incident recovery'],['fde']),sample('search',['retrieval','retrieval tools','ai'])]};
test('one role-specific, verified link in the packet and the actual portfolio field',()=>{
 const job={title:'Forward Deployed Engineer',description:'Build retail retrieval tools.'};
 const selected=selectCaseStudy(job,evidence);
 assert.equal(selected.id,'search');
 assert.equal(selectCaseStudy({...job,description:'Retail systems'},evidence).id,'operations');
 assert.equal(selectCaseStudy({...job,description:'&lt;p&gt;Benefits&lt;/p&gt;&lt;p&gt;AI and retrieval learning budget&lt;/p&gt;'},evidence).id,'operations');
 assert.equal(selectCaseStudy({...job,description:'Benefits\nAI learning budget\nResponsibilities\nBuild retrieval tools.'},evidence).id,'search');
 assert.equal(selectCaseStudy(job,{...evidence,facts:[]}),null);
 const form={fields:[{label:'Portfolio URL',type:'url'},{label:'GitHub',type:'url'}],resume:{},submit:{}};
 const plan=fillPlan(form,{selectedCaseUrl:selected.url,facts:{website:base,github:base+'/git'}});
 assert.deepEqual(plan.actions.map(a=>a.value),[base+'/search',base+'/git']);
});

test('manual receipt freezes the case used, deduplicates the posting and tracks observed stages separately',async t=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'mosaic-case-'));t.after(()=>rm(home,{recursive:true,force:true}));
 const store=new ApplicationStore(home),now=new Date('2026-05-08T12:00:00Z');
 const payload={job:{id:'j',url:base+'/jobs/202',company:'Example',title:'Engineer'},quality:{resume:{sha256:'pdf'}},caseStudies:[evidence.caseStudies[0]]};
 await mkdir(path.join(home,'packets'));
 const id=digest(payload);await store.write('packets/'+id+'.json',{...payload,id,preparedAt:'2026-05-01T12:00:00Z'});
 const input={packetId:id,date:'2026-05-02',reference:'employer receipt',included:true};
 assert.equal((await recordManualReceipt(home,input,now)).recorded,true);
 assert.equal((await recordManualReceipt(home,input,now)).recorded,false);
 const ledger=await store.read('application-ledger.json');
 for(const stage of ['interview-invite','interview','offer','hired'])await recordOutcome(home,{attempt:ledger[0].id,date:'2026-05-07',stage,reference:'ref-'+stage},now);
 const result=summarizeOutcomes(ledger,await store.read('application-outcomes.json'),{now});
 assert.equal(result.applications[0].caseStudyUse,'included');
 assert.deepEqual(result.applications[0].timeline.map(e=>e.stage),['interview-invite','interview','offer','hired']);
 assert.deepEqual(result.byCaseStudy,[{label:'operations',applications:1,invitations:1,interviews:1,offers:1,hires:1}]);
});

test('imported dated receipt is trackable without inventing a case study or counting reused receipts',async t=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'mosaic-import-'));t.after(()=>rm(home,{recursive:true,force:true}));
 const store=new ApplicationStore(home);
 const row={status:'submitted',outcome:'confirmed_received',posting:base+'/jobs/1234',receipt_gmail_id:'example-message',date:'2026-03-02',company:'Example',role:'Engineer'};
 const ledger=reportingLedger([], [row,row,{...row,receipt_gmail_id:''}]);
 assert.equal(ledger.length,1);
 assert.equal(reportingLedger([], [row,{...row,posting:base+'/jobs/1235'}]).length,0);
 await store.write('history.json',[row]);
 await recordOutcome(home,{attempt:ledger[0].id,date:'2026-03-10',stage:'offer',reference:'written offer'});
 const report=summarizeOutcomes(ledger,await store.read('application-outcomes.json'));
 assert.equal(report.applications[0].caseStudyUse,'unknown');
 assert.equal(report.byCaseStudy[0].interviews,0);
 assert.equal(report.byCaseStudy[0].offers,1);
});
