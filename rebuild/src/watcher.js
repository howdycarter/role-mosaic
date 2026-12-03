import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {stat} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {ApplicationStore,digest,postingKey,supportedPosting} from './applications.js';
import {createHistoryLookup,evaluate} from './core.js';
import {roleTrack} from './quality.js';
import {fetchBoardSnapshot} from './sources.js';
import {WatchStore} from './watch-store.js';

const keyFor = url => {try{return postingKey(url);}catch{return null;}};
export const watchFile='posting-watch.sqlite';
const sourceFor=board=>board.type+'/'+board.slug;

export function eligibility(search,history,ledger,excluded) {
  const prior=createHistoryLookup(history);
  const reserved=new Set([...history.map(row=>keyFor(row.posting||row.url)),...ledger.filter(a=>a.status!=='preflight_hold').map(a=>a.postingKey||keyFor(a.url))]);
  return (job,key)=>{
    if(excluded.has(key)||reserved.has(key)||prior(job)||!supportedPosting(job.url))return null;
    return evaluate(job,search).disposition==='match' ? roleTrack(job.title) : null;
  };
}
export async function runWatcher(home,{stop=()=>false,fetcher=fetch}={}) {
  const store=new ApplicationStore(home), db=new WatchStore(path.join(home,watchFile));
  let context,refreshAt=0,inventoryVersion,inventoryRules,priorityCounts,excluded;
  const inFlight=new Map(), providerAt=new Map();
  async function refresh(){
    const [connections,search,history,ledger,policy,settings,info]=await Promise.all([
      store.read('connections.json',{}),store.read('search.json',null),store.read('history.json',[]),
      store.read('application-ledger.json',[]),store.read('application-policy.json',{}),store.read('watcher.json',{}),
      stat(path.join(home,'jobs.json')).catch(error=>{if(error.code!=='ENOENT')throw error;return {};})
    ]);
    if(!Array.isArray(connections.boards)||!search)throw Error('Configure employer boards and search rules before starting the watcher');
    const zone=policy.timezone||'UTC';
    new Intl.DateTimeFormat('en',{timeZone:zone});
    const rules=digest(search), version=[info.ino,info.size,info.mtimeMs].join('/');
    if(version!==inventoryVersion||inventoryRules!==rules){
      const jobs=await store.read('jobs.json',[]);
      if(!context)db.seed(jobs);
      excluded=new Set(jobs.filter(j=>!['new','saved'].includes(j.status||'new')).map(j=>keyFor(j.url)));
      priorityCounts=new Map();
      for(const j of jobs)if(j.listingState==='listed'&&evaluate(j,search).disposition==='match')priorityCounts.set(j.source,(priorityCounts.get(j.source)||0)+1);
      inventoryVersion=version;inventoryRules=rules;
    }
    db.reconcile(ledger);
    const inferred=[...priorityCounts.keys()].sort((a,b)=>priorityCounts.get(b)-priorityCounts.get(a)||a.localeCompare(b)).slice(0,20);
    const priorities=new Set(settings.priorityBoards??inferred);
    const boardMap=new Map(connections.boards.map(b=>[sourceFor(b),b]));
    db.configure([...boardMap.keys()].map(source=>({source,intervalMs:priorities.has(source)?60000:600000})));
    const signature=digest([search,history.map(r=>[r.company,r.role,r.posting,r.url]),ledger.map(a=>[a.postingKey,a.url,a.status]),[...excluded].sort()]);
    return {boardMap,qualify:eligibility(search,history,ledger,excluded),signature,zone};
  }
  async function poll(board,ctx,token){
    const config=ctx.boardMap.get(board.source);
    try {
      const validators=board.signature===ctx.signature?board:{};
      const result=await fetchBoardSnapshot(config,fetcher,validators);
      db.record(board.source,result,{...ctx,token,now:new Date()});
    }catch(error){
      db.failure(board,Date.now(),error.status,error.retryMs,token);
      if(error.status===429 || error.status===503 && error.retryMs)
        db.deferProvider(config.type,Date.now()+Math.max(60000,error.retryMs||0));
    }
  }
  try{
    while(!stop()){
      const now=Date.now();
      if(now>=refreshAt){context=await refresh();refreshAt=Date.now()+60000;}
      const retry=new Map(['ashby','greenhouse','lever'].map(p=>[p,db.providerRetry(p)]));
      for(const board of db.allBoards()){
        if(stop()||inFlight.size>=6)break;
        const provider=context.boardMap.get(board.source)?.type;
        if(!provider||inFlight.has(board.source)||board.nextAt>now||Math.max(providerAt.get(provider)||0,retry.get(provider)||0)>now)continue;
        const token=db.beginPoll(board.source,now);
        if(!token)continue;
        providerAt.set(provider,now+1000);
        inFlight.set(board.source,poll(board,context,token).finally(()=>inFlight.delete(board.source)));
      }
      await sleep(500);
    }
  }finally{await Promise.allSettled([...inFlight.values()]);db.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  if(!process.env.ROLEMOSAIC_HOME||!path.isAbsolute(process.env.ROLEMOSAIC_HOME))throw Error('Set an absolute ROLEMOSAIC_HOME');
  process.umask(0o077);
  let stopping=false;
  for(const sig of ['SIGINT','SIGTERM'])process.once(sig,()=>{stopping=true;});
  await runWatcher(process.env.ROLEMOSAIC_HOME,{stop:()=>stopping});
}
