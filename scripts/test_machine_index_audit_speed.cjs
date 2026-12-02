'use strict';
// The hourly index audit reads the records of a listed page in parallel (at most six at a time) and the runner scans the job records
// and the paper records side by side. Same counts, repairs and orphan list as one read at a time. Synthetic tokens and an in-memory KV only.
const assert = require('assert');
const crypto = require('crypto');
const {setup,token} = require('./test_fulltext_auth_helpers.cjs');
const {hash} = require('./test_doi_library_worker.cjs');
const {runIndexAudit} = require('./muse_review_runner.cjs');
const base = 'https://learn.dryz.info', reviewUrl = base + '/api/muse/review';
const dsh = 'synthetic_downloader_token_0123456789ab';
const INDEX = 'library:machine-index:v1';
const JOBS = 260, DONE_PAPERS = 330, ORPHANS = 25, MISSING = 7;
const runEnv = {GITHUB_EVENT_NAME:'schedule',ACTIONS_ID_TOKEN_REQUEST_URL:'https://unit.actions.githubusercontent.com/token',ACTIONS_ID_TOKEN_REQUEST_TOKEN:'synthetic-runtime-token'};
const stored = (h, key) => { const value = h.values.get(key); return value === undefined ? undefined : JSON.parse(value); };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function putPaper(h, doi, changes = {}) {
  h.values.set('library:paper:' + doi, JSON.stringify({version:1,paper:{id:'doi-' + hash(doi).slice(0, 16),doi,title:'Synthetic audit title for ' + doi,journal:'',authors:[],date:'',datePrecision:'',dateBasis:'',
    ingestedAt:'2026-11-14T01:28:51.000Z',metadataStatus:'external_bibliography_checked',fulltextStatus:'manual_needed',...changes}}));
}
async function create() {
  const h = await setup({clock:{now:Date.now()}});
  h.env.MUSE_FULLTEXT_ENABLED = 'true';
  h.env.MACHINE_TOKENS = JSON.stringify([{id:'dsh',role:'downloader',token:dsh}]);
  const claim = await h.context.worker.fetch(new Request(base + '/api/machine/claim', {method:'POST',headers:{authorization:'Bearer ' + dsh,'content-type':'application/json'},body:JSON.stringify({state:'to-download'})}), h.env);
  assert.equal(claim.status, 200);
  const doc = stored(h, INDEX);
  assert.equal(doc.ready, true);
  const queued = [];
  for (let n = 0; n < JOBS; n++) {
    const doi = '10.1000/audit.' + String(n).padStart(4, '0'), id = crypto.randomUUID(), createdAt = Date.now() - 1e7 + n;
    const state = n % 10 === 0 ? 'queued' : 'available';
    const job = {version:1,id,doi,state,createdAt,updatedAt:createdAt,queueKey:'library:muse-queue:' + String(createdAt).padStart(13, '0') + ':' + id};
    h.values.set('library:muse-job:' + doi, JSON.stringify(job));
    if (state === 'queued') queued.push({doi,job});
  }
  // every waiting task but MISSING of them is in the index
  for (const {doi,job} of queued.slice(MISSING)) doc.entries[doi] = {i:job.id,s:'queued',c:job.createdAt,u:job.updatedAt,e:job.createdAt + 6 * 86400000,w:Date.now()};
  h.values.set(INDEX, JSON.stringify(doc));
  for (let n = 0; n < DONE_PAPERS; n++) putPaper(h, '10.1000/paper.' + String(n).padStart(4, '0'), {journal:'Heart'});
  for (let n = 0; n < ORPHANS; n++) putPaper(h, '10.1000/orphan.' + String(n).padStart(3, '0'));
  return {h,candidates:queued.length};
}
// Every KV get waits a little, as a cold KV read does, and the most reads in flight at once is recorded.
function slowGets(h, ms = 2) {
  const original = h.kv.get.bind(h.kv);
  const seen = {inFlight:0,max:0,count:0};
  h.kv.get = async (...args) => { seen.count++; seen.inFlight++; seen.max = Math.max(seen.max, seen.inFlight); try { await pause(ms); return await original(...args); } finally { seen.inFlight--; } };
  return seen;
}
const audit = async (h, cursor) => h.context.worker.fetch(new Request(reviewUrl, {method:'POST',headers:{authorization:'Bearer ' + await token(h, reviewUrl, 'muse-review.yml'),'content-type':'application/json'},body:JSON.stringify(cursor ? {action:'index-audit',cursor} : {action:'index-audit'})}), h.env);
async function auditChain(h) {
  const total = {scanned:0,candidates:0,missing:0,stale:0,extra:0,repaired:0,papers:0,orphans:0,orphanDois:[],requests:0};
  let cursor = '', report;
  do {
    report = await (await audit(h, cursor)).json();
    assert.equal(report.ok, true);
    for (const key of ['scanned','candidates','missing','stale','extra','repaired','papers','orphans']) total[key] += report[key];
    total.orphanDois.push(...report.orphanDois); total.requests++;
    cursor = report.cursor;
  } while (!report.done && total.requests < 40);
  return total;
}
async function run() {
  // ---- the website: reads in parallel, never more than six at a time, same results as before
  let {h,candidates} = await create();
  const papers = [...h.values.keys()].filter(key => key.startsWith('library:paper:')).length;
  let seen = slowGets(h);
  const started = Date.now();
  const total = await auditChain(h);
  const elapsed = Date.now() - started;
  assert.equal(total.scanned, JOBS);
  assert.equal(total.candidates, candidates);
  assert.deepEqual({missing:total.missing,stale:total.stale,extra:total.extra,repaired:total.repaired}, {missing:MISSING,stale:0,extra:0,repaired:MISSING});
  assert.equal(total.papers, papers, 'every paper record was looked at once');
  assert.equal(total.orphans, ORPHANS);
  assert.deepEqual(total.orphanDois, Array.from({length:20}, (_, n) => '10.1000/orphan.' + String(n).padStart(3, '0')), 'the orphan list keeps key order');
  assert(seen.max > 1 && seen.max <= 6, 'reads run in parallel, at most six at a time: ' + seen.max);
  assert(elapsed < seen.count, 'one read after another would take at least 2 ms per read; in parallel it is well under half: ' + elapsed + ' ms for ' + seen.count + ' reads');
  console.log('  audit of ' + JOBS + ' jobs and ' + papers + ' papers: ' + seen.count + ' reads, ' + total.requests + ' requests, ' + elapsed + ' ms, at most ' + seen.max + ' reads in flight');
  assert.deepEqual(Object.values(await auditChain(h)).slice(2, 6), [0,0,0,0], 'a second audit finds nothing to repair');

  // ---- a read that fails fails the request as before, and no new read starts after it
  ({h} = await create());
  const failing = 'library:muse-job:10.1000/audit.0002';
  const original = h.kv.get.bind(h.kv);
  let reads = 0;
  h.kv.get = async (key, ...rest) => {
    if (key.startsWith('library:muse-job:')) reads++;
    await pause(1);
    if (key === failing) throw new Error('synthetic storage failure');
    return original(key, ...rest);
  };
  const broken = await audit(h, '');
  assert.equal(broken.status, 503);
  assert.equal((await broken.json()).error, 'library_storage');
  assert(reads < 12, 'the request stopped reading after the failure: ' + reads + ' job reads of ' + JOBS);
  h.kv.get = original;

  // ---- the runner: both scans side by side, the job scan stops where the paper scan starts, nothing is counted twice
  ({h,candidates} = await create());
  seen = slowGets(h, 1);
  const bodies = [];
  let open = 0, mostOpen = 0;
  const http = async (url, init) => {
    if (new URL(url).hostname === 'unit.actions.githubusercontent.com') return Response.json({value:await token(h, reviewUrl, 'muse-review.yml')});
    bodies.push(JSON.parse(init.body));
    open++; mostOpen = Math.max(mostOpen, open);
    try { return await h.context.worker.fetch(new Request(url, init), h.env); } finally { open--; }
  };
  const logs = [];
  const summary = await runIndexAudit(runEnv, http, line => logs.push(line));
  assert.equal(mostOpen, 2, 'the job scan and the paper scan run at the same time');
  assert.equal(bodies.filter(body => body.cursor === 'p:').length, 1, 'only the paper scan starts at the hand-over cursor');
  assert.equal(bodies.length, summary.requests);
  assert.equal(summary.scanned, JOBS);
  assert.equal(summary.candidates, candidates);
  assert.equal(summary.papers, papers, 'each paper record is counted once');
  assert.equal(summary.orphans, ORPHANS);
  assert.deepEqual({missing:summary.missing,repaired:summary.repaired,mismatch:summary.mismatch}, {missing:MISSING,repaired:MISSING,mismatch:MISSING});
  assert(logs.some(line => line.includes('孤儿') && line.includes(ORPHANS + ' 条')));
  assert.equal((await runIndexAudit(runEnv, http, () => {})).mismatch, 0, 'the repair stuck');

  // ---- the runner: one scan failing stops the other and the error comes through
  ({h} = await create());
  let auditCalls = 0;
  const failingPapers = async (url, init) => {
    if (new URL(url).hostname === 'unit.actions.githubusercontent.com') return Response.json({value:await token(h, reviewUrl, 'muse-review.yml')});
    auditCalls++;
    if ((JSON.parse(init.body).cursor || '').startsWith('p:')) return Response.json({ok:false,error:'library_storage'}, {status:503});
    await pause(5);
    return h.context.worker.fetch(new Request(url, init), h.env);
  };
  await assert.rejects(runIndexAudit(runEnv, failingPapers, () => {}), error => error.message === 'index_audit_unavailable');
  assert(auditCalls <= 3, 'the job scan stopped after the paper scan failed: ' + auditCalls + ' requests');
  console.log('machine index audit speed tests passed');
}
module.exports = {run};
if (require.main === module) run().catch(err => { console.error(err); process.exit(1); });
