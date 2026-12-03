import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {dayAt, postingKey} from './applications.js';
import {identity} from './core.js';

export class WatchStore {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON');
    this.db.exec([
      'CREATE TABLE IF NOT EXISTS boards (source TEXT PRIMARY KEY, enabled INTEGER NOT NULL, intervalMs INTEGER NOT NULL, nextAt INTEGER DEFAULT 0, checked INTEGER DEFAULT 0, polls INTEGER NOT NULL DEFAULT 0, success INTEGER DEFAULT 0, errors INTEGER DEFAULT 0, http INTEGER, runToken TEXT, etag TEXT, modified TEXT, signature TEXT)',
      'CREATE TABLE IF NOT EXISTS postings (key TEXT PRIMARY KEY, firstSeen INTEGER NOT NULL, foundDay TEXT, eligibleDay TEXT, state TEXT NOT NULL DEFAULT \'waiting\', token TEXT, retryAt INTEGER DEFAULT 0)',
      'CREATE TABLE IF NOT EXISTS listings (source TEXT NOT NULL REFERENCES boards(source), key TEXT NOT NULL REFERENCES postings(key), payload TEXT, track TEXT, PRIMARY KEY(source,key))',
      'CREATE INDEX IF NOT EXISTS byPosting ON listings(key)',
      'CREATE INDEX IF NOT EXISTS byState ON postings(state,retryAt,firstSeen)',
      'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)'
    ].join(';'));
  }
  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {const result=work(); this.db.exec('COMMIT'); return result;}
    catch(error){this.db.exec('ROLLBACK'); throw error;}
  }
  seed(jobs) {
    this.transaction(()=>{
      if(this.db.prepare("SELECT 1 FROM settings WHERE key='seeded'").get())return;
      const insert=this.db.prepare('INSERT OR IGNORE INTO postings(key,firstSeen) VALUES(?,?)');
      for(const job of jobs){
        let key;
        try {key=postingKey(job.url);} catch {continue;}
        insert.run(key,Date.parse(job.firstSeen)||0);
      }
      this.db.prepare("INSERT INTO settings VALUES('seeded','yes')").run();
    });
  }
  configure(boards) {
    this.transaction(()=>{
      this.db.exec('UPDATE boards SET enabled=0');
      const add=this.db.prepare('INSERT INTO boards(source,enabled,intervalMs) VALUES(?,1,?) ON CONFLICT(source) DO UPDATE SET enabled=1,nextAt=min(boards.nextAt, boards.checked+excluded.intervalMs),intervalMs=excluded.intervalMs WHERE boards.intervalMs!=excluded.intervalMs');
      const enable=this.db.prepare('UPDATE boards SET enabled=1 WHERE source=? AND enabled=0');
      for(const {source,intervalMs} of boards){add.run(source,intervalMs); enable.run(source);}
    });
  }
  allBoards(){return this.db.prepare('SELECT * FROM boards WHERE enabled=1 ORDER BY intervalMs,nextAt,source').all();}
  beginPoll(source,now) {
    const token=randomUUID();
    const result=this.db.prepare('UPDATE boards SET runToken=?,nextAt=? WHERE enabled=1 AND source=? AND nextAt<=?')
      .run(token,now+30000,source,now);
    return result.changes===1?token:null;
  }
  deferProvider(provider,until) {
    this.db.prepare("INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE CAST(settings.value AS INTEGER)<CAST(excluded.value AS INTEGER)").run('backoff/'+provider,String(until));
  }
  providerRetry(provider){
    return Number(this.db.prepare('SELECT value FROM settings WHERE key=?').get('backoff/'+provider)?.value||0);
  }
  record(source, snapshot, {now, zone, signature, qualify,token}) {
    const ms=now.getTime(), day=dayAt(now,zone);
    this.transaction(()=>{
      const board=this.db.prepare('SELECT * FROM boards WHERE source=? AND enabled=1').get(source);
      if(!board || board.checked>ms || token && board.runToken!==token)return;
      if(!snapshot.unchanged){
        const insert=this.db.prepare('INSERT OR IGNORE INTO postings(key,firstSeen,foundDay) VALUES(?,?,?)');
        const eligible=this.db.prepare('UPDATE postings SET eligibleDay=? WHERE key=? AND foundDay IS NOT NULL AND eligibleDay IS NULL');
        const member=this.db.prepare('INSERT OR REPLACE INTO listings(source,key,payload,track) VALUES(?,?,?,?)');
        this.db.prepare('DELETE FROM listings WHERE source=?').run(source);
        for(const row of snapshot.jobs){
          const key=postingKey(row.url), job={...row,id:identity(row),listingState:'listed'};
          insert.run(key,ms,board.success?day:null);
          const track=qualify(job,key);
          if(track)eligible.run(day,key);
          member.run(source,key,track?JSON.stringify(job):null,track||null);
        }
      }
      this.db.prepare('UPDATE boards SET runToken=NULL,polls=polls+1,checked=?,success=?,nextAt=?,errors=0,http=?,etag=?,modified=?,signature=? WHERE source=?')
        .run(ms,ms,ms+board.intervalMs,snapshot.unchanged?304:200,snapshot.etag??null,snapshot.modified??null,signature,source);
    });
  }
  failure(board,now,status,retryMs,token=null) {
    const delay=Math.max(retryMs||0,Math.min(3600000,board.intervalMs*2**Math.min(board.errors+1,8)));
    this.db.prepare('UPDATE boards SET runToken=NULL,polls=polls+1,checked=?,errors=errors+1,http=?,nextAt=? WHERE source=? AND (? IS NULL OR runToken=?)')
      .run(now,status||null,now+delay,board.source,token,token);
  }
  // One atomic lease per canonical posting, across all matching boards.
  claim(track,now=Date.now()) {
    return this.transaction(()=>{
      const row=this.db.prepare("SELECT p.key,l.payload FROM postings p JOIN listings l USING(key) JOIN boards b USING(source) WHERE b.enabled=1 AND b.errors=0 AND b.success+2*b.intervalMs>=? AND l.track=? AND p.eligibleDay IS NOT NULL AND p.state IN ('waiting','leased') AND p.retryAt<=? ORDER BY p.firstSeen DESC,p.key LIMIT 1").get(now,track,now);
      if(!row)return null;
      const token=randomUUID();
      this.db.prepare("UPDATE postings SET state='leased',token=?,retryAt=? WHERE key=?").run(token,now+15*60000,row.key);
      return {key:row.key,token,job:JSON.parse(row.payload)};
    });
  }
  finish(claim,state,retryAt=0){
    return this.db.prepare('UPDATE postings SET state=?,retryAt=?,token=NULL WHERE key=? AND token=?').run(state,retryAt,claim.key,claim.token).changes===1;
  }
  reconcile(ledger) {
    const update=this.db.prepare("UPDATE postings SET state=?,token=NULL,retryAt=0 WHERE key=? AND eligibleDay IS NOT NULL AND state!='confirmed' AND state!=?");
    this.transaction(()=>{
      for(const a of ledger){
        let key;
        try{key=a.postingKey||postingKey(a.url);}catch{continue;}
        const state=a.status==='submitted'&&a.receipt?.confirmed?'confirmed':a.status==='submission_unknown'?'uncertain':null;
        if(state)update.run(state,key,state);
      }
    });
  }
  summary(now,zone) {
    const ms=now.getTime(), day=dayAt(now,zone);
    const board=this.db.prepare('SELECT count(*) AS boards,count(CASE WHEN success>0 THEN 1 END) AS initialized,count(CASE WHEN errors>0 THEN 1 END) AS failing,count(CASE WHEN intervalMs=60000 THEN 1 END) AS priorityBoards,coalesce(sum(polls),0) AS completedPolls,max(checked) AS lastCheck FROM boards WHERE enabled=1').get();
    const counts=this.db.prepare('SELECT count(CASE WHEN foundDay=? THEN 1 END) AS newToday,count(CASE WHEN eligibleDay=? THEN 1 END) AS eligibleToday FROM postings').get(day,day);
    const current=this.db.prepare("SELECT count(DISTINCT p.key) AS eligibleListed,count(DISTINCT CASE WHEN p.eligibleDay IS NOT NULL AND p.state='waiting' THEN p.key END) AS queued FROM listings l JOIN postings p USING(key) JOIN boards b USING(source) WHERE b.enabled=1 AND b.errors=0 AND b.success+2*b.intervalMs>=? AND l.payload IS NOT NULL").get(ms);
    const states=Object.fromEntries(this.db.prepare("SELECT state,count(*) AS qty FROM postings WHERE eligibleDay IS NOT NULL GROUP BY state").all().map(r=>[r.state,r.qty]));
    const latest=this.db.prepare("SELECT p.firstSeen,p.state,l.payload FROM postings p JOIN listings l USING(key) JOIN boards b USING(source) WHERE p.eligibleDay IS NOT NULL AND l.payload IS NOT NULL AND b.enabled=1 AND b.errors=0 AND b.success+2*b.intervalMs>=? GROUP BY p.key ORDER BY p.firstSeen DESC,p.key LIMIT 10").all(ms).map(row=>{
      const {company,title,url,publishedAt,lastPublishedAt}=JSON.parse(row.payload);
      return {company,title,url,detectedAt:new Date(row.firstSeen).toISOString(),publishedAt,lastPublishedAt,state:row.state};
    });
    return {day,timezone:zone,...board,...counts,...current,states,latest};
  }
  close(){this.db.close();}
}
