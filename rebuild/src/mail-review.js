// The review overlay and the inbox poller share one workspace lock. Only
// reporting reads these records. The submission worker has its own ledger.
import {postingKey, samePosting} from './applications.js';
import {confirmedReceipt} from './outcomes.js';
import {mailProjection, targets, withArchivedReceipts} from './application-mail.js';

const messageId = /^[a-f0-9]{6,32}$/i;
const senderDomain = /^([a-z0-9-]+\.)+[a-z]{2,}$/i;
const stages = new Set(['screen-invite','interview-invite','interview','offer','hired','rejected','closed']);
const readable = s => typeof s === 'string' && s.trim() && s.length <= 480 && !/[\r\n]/.test(s);
const validDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,10) === s;
const normalize = s => s.normalize('NFKC').toLowerCase().replace(/&/g,' and ').replace(/[^\p{L}\p{N}]+/gu,' ').trim();

function reviewedPosting(p, decisions) {
  if (!readable(p.company) || !readable(p.title) || !samePosting(p.url,p.url) || !validDate(p.date) || !messageId.test(p.receiptId))
    throw Error('Invalid reviewed posting receipt');
  const key = postingKey(p.url);
  if (!decisions.some(d => d.scope === 'posting' && samePosting(d.url,p.url) && d.date >= p.date && normalize(d.company) === normalize(p.company)))
    throw Error('Missing associated review for posting');
  const row = {
    id:'review:'+key, company:p.company, title:p.title, url:p.url,
    status:'submitted', submittedAt:p.date, source:'employer email', caseStudyUse:'unknown',
    receipt:{confirmed:true, posting:p.url, verifiedAt:p.date, text:'Gmail '+p.receiptId}
  };
  if (!confirmedReceipt(row)) throw Error('Invalid employer receipt');
  return row;
}

export async function applyMailReview(store, {decisions=[], postings=[], uncertainChecks=[]}, {preview=false}={}) {
  if (!Array.isArray(decisions) || !Array.isArray(uncertainChecks) || (!decisions.length && !uncertainChecks.length) || new Set(decisions.map(d=>d.id)).size !== decisions.length)
    throw Error('Provide distinct reviewed messages');
  return store.lock(async () => {
    const state = await store.read('application-email.json',{matches:[],review:[]});
    const reviewed = new Map((state.reviewed || []).map(d=>[d.id,d]));
    const archive = new Map((state.reviewedPostings || []).map(p=>[postingKey(p.url),p]));
    const open = new Map(state.review.map(m=>[m.id,m]));
    const matches = new Map(state.matches.map(m=>[m.id,m]));
    const native = await withArchivedReceipts(store,await store.read('application-ledger.json',[]));
    for (const p of postings) {
      const row = reviewedPosting(p,decisions), key = postingKey(p.url);
      if (archive.has(key) && JSON.stringify(archive.get(key)) !== JSON.stringify(row))
        throw Error('Different reviewed receipt already exists');
      archive.set(key,row);
    }
    const history = await store.read('history.json',[]);
    const ledger = [...native,...archive.values()];
    const known = new Map(targets(ledger,history).map(t=>[t.key,t]));
    for (const d of decisions) {
      const queued = open.get(d.id), old = reviewed.get(d.id);
      if (old && JSON.stringify(old) === JSON.stringify(d)) continue;
      if (!queued || queued.date !== d.date || !queued.companies.includes(d.queueCompany) || !messageId.test(d.id) || !messageId.test(d.thread) || !validDate(d.date))
        throw Error('Message differs from the current review queue');
      if (!['posting','role','unresolved'].includes(d.scope) || !readable(d.company) || !readable(d.reason) || !Array.isArray(d.stages) || d.stages.some(s=>!stages.has(s)) || typeof d.receipt !== 'boolean')
        throw Error('Invalid review decision');
      if (d.scope === 'unresolved') {
        if (d.receipt || d.stages.length || d.url) throw Error('An ambiguous message cannot change an application');
        open.set(d.id,{...queued,reason:d.reason});
      } else {
        if (!readable(d.title) || !senderDomain.test(d.domain)) throw Error('Reviewed matches require a title and authenticated sender domain');
        let key;
        if (d.scope === 'posting') {
          if (!samePosting(d.url,d.url)) throw Error('Missing exact posting');
          key = postingKey(d.url);
          const target = known.get(key);
          if (!target || !samePosting(target.url,d.url) || normalize(target.company) !== normalize(d.company))
            throw Error('Reviewed posting must belong to a known application');
        } else {
          key = 'role:'+normalize(d.company)+'/'+normalize(d.title);
        }
        matches.set(d.id,{
          id:d.id, thread:d.thread, date:d.date, domain:d.domain, key, receipt:d.receipt, stages:d.stages,
          ...(d.scope === 'role' ? {company:d.company,title:d.title} : {}),
          ...(d.attribution === 'prior-contact' ? {attribution:'prior-contact'} : {})
        });
        open.delete(d.id);
      }
      reviewed.set(d.id,d);
    }
    const next = {...state,matches:[...matches.values()],review:[...open.values()],reviewed:[...reviewed.values()],reviewedPostings:[...archive.values()]};
    if (uncertainChecks.length) {
      const confirmed = mailProjection(next,ledger,history).confirmed;
      const checks = new Map((state.uncertainChecks || []).map(c=>[postingKey(c.url),c]));
      for (const check of uncertainChecks) {
        if (!samePosting(check.url,check.url) || !validDate(check.date) || !readable(check.reason))
          throw Error('Invalid uncertain application review');
        const key = postingKey(check.url);
        if (!samePosting(known.get(key)?.url,check.url) || confirmed.has(key)) throw Error('Application is outside the uncertain list');
        if (checks.has(key) && checks.get(key).date > check.date) throw Error('A newer application review exists');
        checks.set(key,{url:check.url,date:check.date,reason:check.reason});
      }
      next.uncertainChecks = [...checks.values()];
    }
    if (!preview && JSON.stringify(state) !== JSON.stringify(next)) {
      next.lastReviewed = new Date().toISOString();
      await store.write('application-email.json',next);
    }
    return {reviewed:decisions.length,open:next.review.length};
  });
}
