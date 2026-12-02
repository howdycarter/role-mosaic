import {applyMailReview} from '../../rebuild/src/mail-review.js';
import {home} from '../../rebuild/src/store.js';
import {ApplicationStore,digest} from '../../rebuild/src/applications.js';
import {targets,receiveBatch,ats,hiringConfig,withArchivedReceipts} from '../../rebuild/src/application-mail.js';
const store=new ApplicationStore(home);
const config=await hiringConfig(store);
if(!config?.mailbox||!config?.recipients?.length)throw Error('Configure the application mailbox and recipient aliases');
const [action]=process.argv.slice(2);
if(action==='manifest'){
 const jobs=targets(await withArchivedReceipts(store,await store.read('application-ledger.json',[])),await store.read('history.json',[]),config);
 const state=await store.read('application-email.json',{});
 console.log(JSON.stringify({mailbox:config.mailbox,recipients:config.recipients,
  companies:[...new Set(jobs.flatMap(j=>j.aliases))],domains:[...new Set([...ats,...jobs.flatMap(j=>j.domains)])],
  first:jobs.map(j=>j.since).sort()[0],signature:digest({jobs,mailbox:config.mailbox,recipients:config.recipients,version:1}),previous:state.signature,lastSuccess:state.lastSuccess}));
}else{
 const input=[];for await(const data of process.stdin)input.push(data);
 const data=JSON.parse(Buffer.concat(input).toString());
 if(action==='review'||action==='review-preview')console.log(JSON.stringify(await applyMailReview(store,data,{preview:action==='review-preview'})));
 else if(action==='batch')await receiveBatch(store,data,config);
 else if(['start','success','error'].includes(action))await store.lock(async()=>{
  const state=await store.read('application-email.json',{matches:[],review:[]});
  if(action==='start')state.lastAttempt=data.at;
  if(action==='success')Object.assign(state,{lastSuccess:data.at,signature:data.signature,error:null});
  if(action==='error')state.error='Email check incomplete. The next run will retry.';
  await store.write('application-email.json',state);
 });
 else throw Error('Unknown sync action');
}
