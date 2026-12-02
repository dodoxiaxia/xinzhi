'use strict';
// Full text without Muse: reader upload and open-access copies enter the same quarantine and
// verifier as Muse originals; unclaimed requests wait for Muse instead of dying after one day.
// Synthetic offline fixtures only.
const assert = require('assert');
const {setup,token} = require('./test_fulltext_auth_helpers.cjs');
const fixtures = require('./machine_identity_fixtures.cjs');
const {doi,title,hash,error} = require('./test_doi_library_worker.cjs');
const {runReview} = require('./muse_review_runner.cjs');
const base = 'https://learn.dryz.info',reviewUrl = base + '/api/muse/review',secret = 'synthetic_muse_key_0123456789_abcdef';
const original = Buffer.from('%PDF-1.7\nSynthetic reader copy\n' + 'x'.repeat(52000) + '\n%%EOF\n');
async function create(options = {}) {const h = await setup(options);h.context.DecompressionStream = DecompressionStream;h.env.MUSE_FULLTEXT_ENABLED = 'true';h.env.MUSE_FULLTEXT_KEY = secret;return h;}
function form(fields) {const data = new FormData();for (const [k,v] of fields) data.append(k,v);return data;}
function readerUpload(h,options = {}) {
  const body = options.body || form([['pdf',new Blob([options.bytes || original],{type:'application/pdf'}),'paper.pdf'],['passphrase',options.passphrase || 'synthetic-passphrase']]);
  return h.context.worker.fetch(new Request(base + '/api/muse/reader-upload?doi=' + encodeURIComponent(doi),{method:'POST',body,headers:{accept:options.accept || 'application/json',...(options.headers || {})}}),h.env);
}
async function claimMuse(h) {return h.context.worker.fetch(new Request(base + '/api/muse/claim',{method:'POST',headers:{authorization:'Bearer ' + secret,'content-type':'application/json'},body:'{}'}),h.env);}
async function review(h,body) {
  const auth = await token(h,reviewUrl,'muse-review.yml');
  return h.context.worker.fetch(new Request(reviewUrl,{method:'POST',headers:{authorization:'Bearer ' + auth,'content-type':'application/json'},body:JSON.stringify(body)}),h.env);
}
const job = h => JSON.parse(h.values.get('library:muse-job:' + doi));
(async () => {
  // The upload page is a plain form and never asks Muse or a publisher for anything.
  let h = await create();
  const page = await h.context.worker.fetch(new Request(base + '/api/muse/reader-upload?doi=' + encodeURIComponent(doi),{headers:{accept:'text/html'}}),h.env);
  const pageHtml = await page.text();
  assert.equal(page.status,200); assert(pageHtml.includes('enctype="multipart/form-data"')); assert(pageHtml.includes('type="file"')); assert(!/<script\b/i.test(pageHtml));
  assert.equal(h.calls.length,0); assert.equal(h.writes.length,0);

  // Wrong passphrase, cross-site posts and non-PDF files are refused before anything is stored.
  await error(await readerUpload(h,{passphrase:'wrong'}),403,'pdf_passphrase_invalid');
  const retryPage = await readerUpload(h,{passphrase:'wrong',accept:'text/html'}); assert.equal(retryPage.status,403); assert((await retryPage.text()).includes('全文口令不正确'));
  await error(await readerUpload(h,{headers:{'sec-fetch-site':'cross-site'}}),403,'pdf_origin');
  await error(await readerUpload(h,{bytes:Buffer.from('<html>' + 'x'.repeat(60000) + '</html>')}),415,'muse_bad_pdf');
  await error(await readerUpload(h,{bytes:Buffer.from('%PDF-1.7\nsmall\n%%EOF\n')}),413,'muse_bad_pdf');
  await error(await readerUpload(h,{headers:{'content-length':String(20 * 1024 * 1024 + 65536 + 1)}}),413,'file_too_large');
  await error(await readerUpload(h,{body:form([['pdf',new Blob([original]),'a.pdf'],['passphrase','synthetic-passphrase'],['extra','x']])}),400,'pdf_bad_form');
  assert.equal(h.writes.filter(w => w.key.startsWith('library:muse')).length,0);

  // A reader upload with no earlier request saves the official bibliography and goes to quarantine.
  const accepted = await readerUpload(h); assert.equal(accepted.status,202);
  const intake = await accepted.json(); assert.equal(intake.job.stage,'verifying'); assert.equal(intake.status,'pending'); assert(intake.job.message.includes('上传的 PDF'));
  assert.equal(intake.archive.sides.drive,'pending','a reader upload is not a Drive copy');
  assert.equal(job(h).source,'reader_upload'); assert(!('driveFileId' in job(h)));
  assert(!h.values.has('library:pdf:' + hash(original)),'unverified upload is never downloadable');
  assert.equal((await (await claimMuse(h)).json()).task,null,'Muse is not asked to fetch a paper the reader already supplied');
  await error(await readerUpload(h),409,'muse_busy');

  // The existing GitHub verifier finishes it exactly like a Muse original.
  const candidate = (await (await review(h,{action:'claim'})).json()).task;
  assert.equal(candidate.doi,doi); assert.equal(candidate.title,title); assert.equal(candidate.sha256,hash(original));
  const done = await review(h,{action:'complete',taskId:candidate.taskId,doi,leaseId:candidate.leaseId,sha256:candidate.sha256,bytes:candidate.bytes,result:'verified',pages:3,method:'dual_parser_all_pages_title_doi'});
  const result = await done.json(); assert.equal(result.job.state,'available'); assert.equal(result.archive.sides.drive,'pending');
  const download = await h.request('/api/fulltext'); assert.equal(download.status,200); assert.deepEqual(Buffer.from(await download.arrayBuffer()),original);

  // A request whose queue time ran out offers the upload, and the upload replaces the stopped task.
  let clock = {now:Date.now()};
  h = await create({clock});
  assert.equal((await h.request()).status,202);
  const queuedHtml = await (await h.request('/api/acquire',{method:'GET',headers:{accept:'text/html'}})).text();
  assert(queuedHtml.includes('/api/muse/reader-upload?doi='),'a waiting request already offers the upload');
  const firstQueue = job(h).queueKey;
  clock.now += 2 * 86400000;
  assert.equal(h.context.musePublicJob(job(h)).state,'queued','two days without Muse is still a live request');
  const lateClaim = await (await claimMuse(h)).json(); assert.equal(lateClaim.task.doi,doi,'Muse can still pick it up after a day');
  clock = {now:Date.now()};
  h = await create({clock}); assert.equal((await h.request()).status,202);
  clock.now += 6 * 86400000 + 1000;
  assert.equal((await (await claimMuse(h)).json()).task,null);
  const stopped = job(h); assert.equal(stopped.state,'failed'); assert.equal(stopped.reason,'queue_expired');
  const stoppedHtml = await (await h.request('/api/acquire',{method:'GET',headers:{accept:'text/html'}})).text();
  assert(stoppedHtml.includes('排队过久')); assert(stoppedHtml.includes('/api/muse/reader-upload?doi=')); assert(stoppedHtml.includes('/api/muse/retry?doi='));
  const replaced = await readerUpload(h); assert.equal(replaced.status,202); assert.notEqual(job(h).id,stopped.id); assert.equal(job(h).state,'verifying');
  assert(!h.values.has(stopped.queueKey)); assert(firstQueue);

  // A live Muse acquisition is never raced by an upload.
  h = await create(); assert.equal((await h.request()).status,202); assert((await (await claimMuse(h)).json()).task);
  await error(await readerUpload(h),409,'muse_busy'); assert.equal(job(h).state,'running');

  // An open-access PDF registered for the DOI skips the Muse queue but still waits for verification.
  // The open-access file must pass the first-page identity check (synthetic copy carrying this DOI and title).
  const oaPdf = fixtures.flateEol({doi,title});
  h = await create({oa:true,pdfResponse:() => new Response(oaPdf,{headers:{'content-type':'application/pdf'}})});
  const oa = await h.request(); assert.equal(oa.status,202); const oaJob = (await oa.json()).job;
  assert.equal(oaJob.stage,'verifying'); assert.equal(job(h).source,'open_access');
  assert(!h.values.has('library:pdf:' + hash(oaPdf))); assert.equal((await (await claimMuse(h)).json()).task,null);
  assert(![...h.values.keys()].some(k => k.startsWith('library:muse-queue:')),'nothing is queued for Muse');

  // A blocked or too-small open-access copy falls back to the Muse queue.
  h = await create({oa:true,pdfResponse:() => new Response('blocked',{status:403})});
  assert.equal((await (await h.request()).json()).job.stage,'queued');
  h = await create({oa:true});
  assert.equal((await (await h.request()).json()).job.stage,'queued','a tiny file is not treated as the article');
  // A new candidate asks GitHub for a verification run right away; one run covers a burst.
  const dispatches = h => h.calls.filter(c => c.url.href === 'https://api.github.com/repos/dodoxiaxia/xinzhi/actions/workflows/muse-review.yml/dispatches');
  h = await create(); h.env.MUSE_REVIEW_DISPATCH_TOKEN = 'github_pat_synthetic_dispatch_0123456789';
  assert.equal((await readerUpload(h)).status,202,'a failed dispatch never fails the upload');
  assert.equal(dispatches(h).length,1); const sent = dispatches(h)[0].init;
  assert.equal(sent.method,'POST'); assert.equal(sent.headers.authorization,'Bearer github_pat_synthetic_dispatch_0123456789'); assert.deepEqual(JSON.parse(sent.body),{ref:'main'});
  h.values.delete('library:muse-job:' + doi);
  assert.equal((await readerUpload(h,{bytes:Buffer.concat([original.subarray(0,20),Buffer.from('y'),original.subarray(20)])})).status,202);
  assert.equal(dispatches(h).length,1,'a second candidate inside two minutes reuses the pending run');
  h = await create(); assert.equal((await readerUpload(h)).status,202); assert.equal(dispatches(h).length,0,'no token, no dispatch');
  // The dedupe key uses KV's shortest TTL (60 s); the dispatched run itself covers the gap (below).
  h = await create(); h.env.MUSE_REVIEW_DISPATCH_TOKEN = 'github_pat_synthetic_dispatch_0123456789';
  assert.equal((await readerUpload(h)).status,202);
  assert.equal(h.writes.find(w => w.key === 'library:muse-review-dispatch').opts.expirationTtl,60);

  // Regression: a run dispatched the moment an upload lands can start before KV shows the candidate.
  // It used to exit with processed:0 and leave the upload to the late hourly schedule. A dispatched run now
  // keeps claiming (15 s apart); a scheduled run never waits.
  const lagging = async (event, lagClaims) => {
    const hh = await create(); assert.equal((await readerUpload(hh)).status,202);
    let hidden = lagClaims; const waits = [];
    const http = async (url,init) => {
      if (new URL(url).hostname === 'unit.actions.githubusercontent.com') return Response.json({value:await token(hh,reviewUrl,'muse-review.yml',{event_name:event})});
      if (init && init.body && JSON.parse(init.body).action === 'claim' && hidden-- > 0) return Response.json({ok:true,task:null});
      return hh.context.worker.fetch(new Request(url,init),hh.env);
    };
    const env = {GITHUB_EVENT_NAME:event,ACTIONS_ID_TOKEN_REQUEST_URL:'https://unit.actions.githubusercontent.com/token',ACTIONS_ID_TOKEN_REQUEST_TOKEN:'synthetic-runtime-token'};
    const processed = await runReview(env,http,async (bytes,t) => ({verified:true,pages:3,method:'dual_parser_all_pages_title_doi',sha256:t.sha256,bytes:t.bytes}),() => {},async ms => { waits.push(ms); });
    return {processed,waits,state:job(hh).state};
  };
  let lag = await lagging('workflow_dispatch',2);
  assert.deepEqual([lag.processed,lag.state],[1,'available'],'a dispatched run finds the upload once KV catches up'); assert.equal(lag.waits.length,2 + 9,'two lagging polls, then it stays about two minutes after the last original for any follow-up upload'); assert(lag.waits.every(ms => ms === 15000));
  lag = await lagging('workflow_dispatch',99);
  assert.equal(lag.processed,0); assert.equal(lag.waits.length,9,'a dispatched run gives up after about two minutes of nothing');
  lag = await lagging('schedule',1);
  assert.deepEqual([lag.processed,lag.waits.length],[0,0],'the scheduled run exits at once; it must never hold a runner');

  // Batch size: 20 per run by default (MUSE_REVIEW_MAX_TASKS overrides, 1–50), and no new claim after the time budget,
  // so the review loop plus the index audit stay inside the workflow's 20-minute timeout.
  const crypto = require('crypto');
  const batch = ({queued, event = 'schedule', extra = {}, verifyMs = 0, arrivals = null}) => {
    let clock = 0, made = 0, claims = 0, polls = 0; const queue = [], logs = [];
    const addTask = () => {
      const bytes = Buffer.from('%PDF-1.7\nSynthetic batch ' + made + '\n' + 'x'.repeat(52000) + '\n%%EOF\n');
      queue.push({taskId:crypto.randomUUID(),leaseId:crypto.randomUUID(),doi:'10.5555/batch.' + made++,title:'Synthetic batch paper',sha256:crypto.createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length,raw:bytes});
    };
    for (let i = 0; i < queued; i++) addTask();
    const leased = new Map();
    const http = async (url,init) => {
      if (new URL(url).hostname === 'unit.actions.githubusercontent.com') return Response.json({value:'synthetic.oidc.token'});
      if (init.method === 'GET') return Response.json({ok:false,error:'muse_bad_request',protocolVersion:3},{status:405});
      const input = JSON.parse(init.body);
      if (input.action === 'claim' || input.action === 'recheck') {
        claims++;
        const next = queue.shift(); if (!next) return Response.json({ok:true,task:null});
        leased.set(next.taskId,next); const {raw,...task} = next; return Response.json({ok:true,task});
      }
      const task = leased.get(input.taskId);
      if (input.action === 'bytes') return new Response(task.raw,{headers:{'content-type':'application/pdf'}});
      return Response.json({ok:true,job:{doi:task.doi,id:task.taskId,state:'available'},archive:{complete:false}});
    };
    const env = {GITHUB_EVENT_NAME:event,ACTIONS_ID_TOKEN_REQUEST_URL:'https://unit.actions.githubusercontent.com/token',ACTIONS_ID_TOKEN_REQUEST_TOKEN:'synthetic-runtime-token',...extra};
    const verify = async (bytes,t) => { clock += verifyMs; return {verified:true,pages:3,method:'dual_parser_all_pages_title_doi',sha256:t.sha256,bytes:t.bytes}; };
    const wait = async ms => { clock += ms; if (ms === 15000 && arrivals && ++polls % arrivals === 0) addTask(); };
    return runReview(env,http,verify,x => logs.push(x),wait,() => clock).then(processed => ({processed,claims,left:queue.length,clock,summary:JSON.parse(logs.at(-1))}));
  };
  let run = await batch({queued:30});
  assert.deepEqual([run.processed,run.claims,run.left],[20,20,10],'a run takes 20 originals by default and leaves the rest for the next run');
  assert.deepEqual(run.summary,{processed:20,limit:20,scope:'uploaded_originals_only'});
  run = await batch({queued:12});
  assert.deepEqual([run.processed,run.claims,run.left],[12,13,0],'a short backlog is drained and the run ends on the first empty claim');
  run = await batch({queued:30,extra:{MUSE_REVIEW_MAX_TASKS:' 7 '}});
  assert.deepEqual([run.processed,run.summary.limit,run.left],[7,7,23],'MUSE_REVIEW_MAX_TASKS sets the batch size');
  run = await batch({queued:60,extra:{MUSE_REVIEW_MAX_TASKS:'50'}});
  assert.equal(run.processed,50,'50 is the largest accepted batch');
  run = await batch({queued:30,extra:{MUSE_REVIEW_MAX_TASKS:''}});
  assert.equal(run.processed,20,'an empty value means the default');
  for (const bad of ['0','51','100','-1','5.5','abc','1e1','20 papers'])
    await assert.rejects(runReview({GITHUB_EVENT_NAME:'schedule',MUSE_REVIEW_MAX_TASKS:bad},async () => { throw new Error('unexpected network'); }),/invalid_review_limit/,bad);
  // Slow originals: at 70 s each the 6-minute claim budget stops the run after 6, not 20.
  run = await batch({queued:30,verifyMs:70000});
  assert.deepEqual([run.processed,run.claims,run.summary.stopped],[6,6,'time_budget'],'no new claim once the budget is spent');
  assert(run.clock < 360000 + 70000,'the last claim started inside the budget');
  // A dispatched run waits for follow-up uploads; uploads trickling in every few polls must not keep it past the budget.
  run = await batch({queued:1,event:'workflow_dispatch',arrivals:4});
  assert.equal(run.summary.stopped,'time_budget'); assert(run.processed > 1 && run.processed < 20); assert(run.clock <= 360000 + 15000,'the patient wait also ends at the budget');
  run = await batch({queued:3,event:'workflow_dispatch'});
  assert.deepEqual([run.processed,run.summary.stopped],[3,undefined],'without trickling uploads the patient wait still ends after nine idle polls');
  // A single-DOI recheck stays a one-paper run whatever the batch setting.
  run = await batch({queued:5,event:'workflow_dispatch',extra:{MUSE_REVIEW_MAX_TASKS:'50',MUSE_RECHECK_DOI:'10.5555/batch.0'}});
  assert.deepEqual([run.processed,run.claims,run.summary.limit],[1,1,1]);

  console.log('Muse reader upload, open-access first and six-day queue window passed');
})().catch(error => {console.error(error);process.exitCode = 1;}).then(() => { require('./test_oa_identity_guard.cjs'); require('./test_muse_legacy_switch.cjs'); require('./test_r2_archive.cjs'); require('./test_edge_metrics.cjs'); require('./test_d1_shadow.cjs'); require('./test_d1_backfill.cjs'); require('./test_download_notify.cjs'); }); // run after this file
