'use strict';
const assert = require('assert');
const {setup,token} = require('./test_fulltext_auth_helpers.cjs');
const {doi,title,pdf,hash,seed,error} = require('./test_doi_library_worker.cjs');
const {runReview} = require('./muse_review_runner.cjs');
const base = 'https://learn.dryz.info',reviewUrl = base + '/api/muse/review',secret = 'synthetic_muse_key_0123456789_abcdef';
const original = Buffer.from('%PDF-1.7\nSynthetic private original\n' + 'x'.repeat(52000) + '\n%%EOF\n');
async function create(options = {}) {const h = await setup(options);h.env.MUSE_FULLTEXT_ENABLED = 'true';h.env.MUSE_FULLTEXT_KEY = secret;return h;}
async function api(h,path,body = {},options = {}) {
  const headers = {authorization:'Bearer ' + (options.key || secret),'content-type':'application/json',...(options.headers || {})};
  return h.context.worker.fetch(new Request(base + '/api/muse/' + path,{method:options.method || 'POST',headers,body:options.raw === undefined ? JSON.stringify(body) : options.raw}),h.env);
}
async function review(h,body,options = {}) {
  const auth = options.token === undefined ? await token(h,reviewUrl,'muse-review.yml',options.claims) : options.token;
  return h.context.worker.fetch(new Request(reviewUrl,{method:'POST',headers:{authorization:'Bearer ' + auth,'content-type':'application/json'},body:JSON.stringify(body)}),h.env);
}
async function enqueue(h) {const r = await h.request();assert.equal(r.status,202);return (await r.json()).job;}
async function claim(h) {const r = await api(h,'claim');assert.equal(r.status,200);return (await r.json()).task;}
function identity(task) {return {doi:task.doi,taskId:task.taskId,leaseId:task.leaseId};}
async function upload(h,task,bytes = original) {
  const receipt = await api(h,'receipt',{...identity(task),state:'uploaded',sha256:hash(bytes),bytes:bytes.length,driveFileId:'syntheticDriveFileId12345'});
  assert.equal(receipt.status,200);
  const progress = await receipt.json(); assert.equal(progress.job.stage,'uploading'); assert(!JSON.stringify(progress.job).includes('leaseId'));
  return api(h,'upload',{}, {method:'PUT',raw:bytes,headers:{'content-type':'application/pdf','x-muse-doi':task.doi,'x-muse-task-id':task.taskId,'x-muse-lease-id':task.leaseId}});
}
const proof = task => ({action:'complete',...identity(task),sha256:task.sha256,bytes:task.bytes,result:'verified',pages:13,method:'dual_parser_all_pages_title_doi'});
(async () => {
  let h = await setup(); await error(await api(h,'claim'),503,'muse_disabled'); assert.equal(h.reads.length,0);
  const protocol = await (await h.context.worker.fetch(new Request(base + '/api/muse/protocol'),h.env)).json(); assert.equal(protocol.enabled,false); assert.equal(protocol.upload.body,'original_pdf_bytes'); assert.equal(h.reads.length,0); assert.equal(h.calls.length,0);
  h = await create(); await error(await api(h,'claim',{}, {key:'wrong'}),401,'muse_unauthorized'); assert.equal(h.reads.length,0); assert.equal(h.writes.length,0); assert.equal(h.calls.length,0);
  const enabledProtocol = await (await h.context.worker.fetch(new Request(base + '/api/muse/protocol'),h.env)).json(); assert.equal(enabledProtocol.enabled,true); assert(!JSON.stringify(enabledProtocol).includes(secret));
  await error(await review(h,{action:'claim'},{token:secret}),401,'job_auth'); assert.equal(h.reads.length,0);
  h.env.GROK_FULLTEXT_ENABLED = 'true'; await error(await api(h,'claim'),409,'muse_owner_conflict'); assert.equal(h.reads.length,0);
  h = await create(); h.env.FULLTEXT_ASYNC_ENABLED = 'true'; await error(await api(h,'claim'),409,'muse_owner_conflict');
  h = await create(); const queued = await enqueue(h),writes = h.writes.length;
  const again = await enqueue(h); assert.equal(again.id,queued.id); assert.equal(h.writes.length,writes);
  assert(h.calls.every(c => ['api.crossref.org','api.unpaywall.org','api.openalex.org'].includes(c.url.hostname)),'enqueue only reads bibliography and open-access catalogues'); assert(!JSON.stringify(again).includes(secret));
  const lookup = await (await h.request('/api/library',{method:'GET'})).json(); assert.equal(lookup.job.state,'queued'); assert.equal(lookup.job.stage,'queued'); assert.equal(lookup.status,'pending'); assert.equal(lookup.paper.fulltextStatus,'pending'); assert(!lookup.error); assert(!Object.hasOwn(lookup,'retryAfter')); assert.equal(JSON.parse(h.values.get('library:paper:' + doi)).paper.fulltextStatus,'manual_needed','projection does not mutate bibliography');
  assert.equal(h.context.museNextVerificationAt(Date.parse('2026-10-09T11:22:00Z')),'2026-10-09T11:23:00.000Z');
  assert.equal(h.context.museNextVerificationAt(Date.parse('2026-10-09T11:23:00Z')),'2026-10-09T12:23:00.000Z');
  const priorAttempt = h.values.get('library:attempt:' + doi);
  h.values.set('library:attempt:' + doi,JSON.stringify({paused:true,error:'library_paused',status:'pending'}));
  const stillPaused = await (await h.request('/api/library',{method:'GET'})).json(); assert.equal(stillPaused.paused,true); assert.equal(stillPaused.error,'library_paused','active progress does not hide an actual pause');
  h.values.set('library:attempt:' + doi,priorAttempt);
  const page = await h.request('/api/acquire',{method:'GET',headers:{accept:'text/html'}}); assert.equal(page.status,202); assert((await page.text()).includes('60 秒只更新状态'));
  const task = await claim(h); assert.equal(task.taskId,queued.id); assert.equal(task.title,title); assert.deepEqual(task.sources,['open_access','authorized_hamburg']);
  assert.equal((await (await api(h,'claim')).json()).task,null,'one acquisition owner, no repeated lease');
  await error(await api(h,'receipt',{...identity(task),leaseId:'00000000-0000-4000-8000-000000000001',state:'failed'}),409,'muse_stale');
  await error(await api(h,'receipt',{...identity(task),state:'uploaded',sha256:hash(original),bytes:original.length,driveFileId:'https://evil.test/pdf'}),400,'muse_bad_request');
  await error(await api(h,'receipt',{...identity(task),state:'running',cookie:'secret'}),400,'muse_bad_request');
  const uploaded = await upload(h,task); assert.equal(uploaded.status,200); const intake = await uploaded.json(); assert.equal(intake.verified,false); assert.equal(intake.job.state,'pending'); assert.equal(intake.job.stage,'verifying'); assert(intake.job.nextVerificationAt); assert.equal(intake.job.nextCheckSeconds,60);
  const verifyingLookup = await (await h.request('/api/library',{method:'GET'})).json(); assert.equal(verifyingLookup.status,'pending'); assert.equal(verifyingLookup.job.stage,'verifying'); assert(!verifyingLookup.error); assert(!Object.hasOwn(verifyingLookup,'retryAfter'));
  const catalog = await (await h.request('/api/library',{method:'GET',query:'limit=20'})).json(); assert.equal(catalog.papers[0].fulltextStatus,'pending'); assert.equal(catalog.jobs[0].stage,'verifying');
  const waitingHtml = await (await h.request('/api/acquire',{method:'GET',headers:{accept:'text/html'}})).text(); assert(waitingHtml.includes('等待下一轮核验')); assert(!/下一批计划|计划北京时间|\d\d:23/.test(waitingHtml.replace(/<!--han-->[\s\S]*?<!--\/han-->/g,'')),'no schedule-derived clock time is promised'); assert(waitingHtml.includes('已收到 PDF，正在核验')); assert(!waitingHtml.includes('回到网站搜索')); assert(waitingHtml.includes('aria-current="step"')); assert(!waitingHtml.includes('syntheticDriveFileId')); assert(!waitingHtml.includes(task.leaseId)); assert.equal(intake.archive.complete,false);
  const deliveryTime = JSON.parse(h.values.get('library:muse-job:' + doi)).receivedAt;
  const initialNow = h.context.Date.now;
  try {
    h.context.Date.now = () => Date.parse(intake.job.nextVerificationAt) + 60000;
    const delayed = await (await h.request('/api/library',{method:'GET'})).json();
    assert.equal(delayed.job.nextVerificationAt,intake.job.nextVerificationAt,'the planned time is anchored to delivery, not every refresh');
    assert.equal(delayed.job.verificationDelayed,true); assert(delayed.job.message.includes('计划核验时间已到'));
    const duplicatePut = await api(h,'upload',{}, {method:'PUT',raw:original,headers:{'content-type':'application/pdf','x-muse-doi':task.doi,'x-muse-task-id':task.taskId,'x-muse-lease-id':task.leaseId}});
    assert.equal(duplicatePut.status,200); assert.equal((await duplicatePut.json()).job.nextVerificationAt,intake.job.nextVerificationAt);
    assert.equal(JSON.parse(h.values.get('library:muse-job:' + doi)).receivedAt,deliveryTime,'duplicate upload preserves first delivery');
    const legacy = JSON.parse(h.values.get('library:muse-job:' + doi)); delete legacy.receivedAt; legacy.updatedAt = deliveryTime;
    assert.equal(h.context.musePublicJob(legacy).nextVerificationAt,intake.job.nextVerificationAt,'existing candidates use their original updatedAt');
  } finally { h.context.Date.now = initialNow; }
  const current = JSON.parse(h.values.get('library:paper:' + doi)); assert.notEqual(current.paper.fulltextStatus,'available');
  assert(!h.values.has('library:pdf:' + hash(original)),'unverified bytes cannot be served as full text');
  const duplicate = await api(h,'receipt',{...identity(task),state:'uploaded',sha256:hash(original),bytes:original.length,driveFileId:'syntheticDriveFileId12345'}); assert.equal(duplicate.status,200); assert.equal((await duplicate.json()).needsUpload,false);
  const reviewClaim = await review(h,{action:'claim'}); assert.equal(reviewClaim.status,200); const candidate = (await reviewClaim.json()).task;
  assert.equal(candidate.sha256,hash(original)); assert.notEqual(candidate.leaseId,task.leaseId);
  const privateBytes = await review(h,{action:'bytes',...identity(candidate)}); assert.deepEqual(Buffer.from(await privateBytes.arrayBuffer()),original);
  await error(await review(h,{...proof(candidate),pages:0}),400,'muse_bad_request');
  await error(await review(h,{...proof(candidate),method:'agent_says_ok'}),400,'muse_bad_request');
  const done = await review(h,proof(candidate)); assert.equal(done.status,200); const result = await done.json(); assert.equal(result.job.state,'available'); assert.equal(result.job.stage,'available');
  const readyCatalog = await (await h.request('/api/library',{method:'GET',query:'limit=20'})).json(); assert.equal(readyCatalog.papers[0].fulltextStatus,'available','task transitions invalidate catalog cache'); assert.equal(result.archive.complete,false); assert.equal(result.archive.sides.drive,'reported');
  const ready = await h.request('/api/fulltext'); assert.equal(ready.status,200); assert.deepEqual(Buffer.from(await ready.arrayBuffer()),original); assert.equal(ready.headers.get('x-xinzhi-archive-status'),'not-confirmed');
  assert.equal((await h.request('/api/fulltext',{passphrase:'wrong'})).status,403);
  const savedWrites = h.writes.length; assert.equal((await review(h,proof(candidate))).status,200); assert.equal(h.writes.length,savedWrites,'duplicate verified receipt is idempotent');
  assert(!JSON.stringify(result).includes('syntheticDriveFileId')); assert(!JSON.stringify(result).includes('leaseId')); assert(!JSON.stringify(result).includes(secret));
  h = await create(); await enqueue(h); const bad = await claim(h); const malformed = Buffer.from('<html>' + 'x'.repeat(52000) + '</html>'); await error(await upload(h,bad,malformed),409,'library_identity'); assert(!h.values.has('library:pdf:' + hash(malformed)));
  h = await create({putError:k => k.startsWith('library:muse-candidate:')}); await enqueue(h); const failed = await claim(h); await error(await upload(h,failed),503,'library_storage'); assert.equal(JSON.parse(h.values.get('library:muse-job:' + doi)).state,'uploading');
  h = await create(); await enqueue(h); const loginTask = await claim(h); assert.equal((await api(h,'receipt',{...identity(loginTask),state:'login_required'})).status,200);
  assert.equal((await (await api(h,'claim')).json()).task,null); assert.equal((await api(h,'receipt',{...identity(loginTask),state:'running'})).status,200,'same owner resumes after browser login');
  assert.equal(JSON.parse(h.values.get('library:muse-job:' + doi)).id,loginTask.taskId);
  h = await create(); await enqueue(h); const queuedNow = h.context.Date.now, waited = Date.now() + 2 * 86400000; h.context.Date.now = () => waited;
  try {
    const lateTask = await claim(h); assert.equal((await api(h,'receipt',{...identity(lateTask),state:'running'})).status,200,'a request that waited in the queue is not expired on claim');
    assert.equal((await api(h,'receipt',{...identity(lateTask),state:'login_required'})).status,200);
    assert.equal((await api(h,'receipt',{...identity(lateTask),state:'running'})).status,200,'login resume counts 24 hours from the claim, not the queue entry');
    assert.equal((await api(h,'receipt',{...identity(lateTask),state:'login_required'})).status,200);
    h.context.Date.now = () => waited + 86400000; await error(await api(h,'receipt',{...identity(lateTask),state:'running'}),409,'muse_stale');
  } finally { h.context.Date.now = queuedNow; }
  h = await create(); await enqueue(h); const rejectedTask = await claim(h); assert.equal((await upload(h,rejectedTask)).status,200); const rejectedCandidate = (await (await review(h,{action:'claim'})).json()).task;
  assert.equal((await review(h,{...proof(rejectedCandidate),result:'rejected',pages:0})).status,200); assert(!h.values.has('library:pdf:' + hash(original))); assert.equal(JSON.parse(h.values.get('library:muse-job:' + doi)).state,'review');
  const recheckInput = {action:'recheck',doi}, manualReview = {claims:{event_name:'workflow_dispatch'}};
  const recheckReads = h.reads.length, recheckWrites = h.writes.length;
  await error(await review(h,recheckInput,{token:secret}),401,'job_auth');
  for (const event_name of ['push','schedule']) await error(await review(h,recheckInput,{claims:{event_name}}),401,'job_auth');
  assert.equal(h.reads.length,recheckReads,'only explicit maintainer dispatch can reopen quarantine');
  assert.equal(h.writes.length,recheckWrites);
  await error(await review(h,{...recheckInput,cookie:'synthetic'},manualReview),400,'muse_bad_request');
  await error(await review(h,{action:'recheck',doi:doi.toUpperCase()},manualReview),400,'muse_bad_request');
  const candidateKey = 'library:muse-candidate:' + hash(original);
  h.values.set(candidateKey,Buffer.from('corrupt'));
  await error(await review(h,recheckInput,manualReview),502,'library_integrity');
  assert.equal(JSON.parse(h.values.get('library:muse-job:' + doi)).state,'review');
  h.values.set(candidateKey,original);
  const savedAttempt = h.values.get('library:attempt:' + doi);
  h.values.set('library:attempt:' + doi,JSON.stringify({paused:true}));
  await error(await review(h,recheckInput,manualReview),423,'library_paused');
  assert.equal(JSON.parse(h.values.get('library:muse-job:' + doi)).state,'review');
  h.values.set('library:attempt:' + doi,savedAttempt);
  const rechecked = await review(h,recheckInput,manualReview); assert.equal(rechecked.status,200);
  const recheckedTask = (await rechecked.json()).task;
  assert.equal(recheckedTask.taskId,rejectedCandidate.taskId); assert.equal(recheckedTask.sha256,hash(original));
  assert.notEqual(recheckedTask.leaseId,rejectedCandidate.leaseId,'old verification receipt cannot decide the new review');
  assert.deepEqual(h.values.get(candidateKey),original,'maintenance does not replace the uploaded original');
  assert(!h.values.has('library:pdf:' + hash(original)),'recheck does not publish before proof');
  await error(await review(h,proof(rejectedCandidate),manualReview),409,'muse_stale');
  const repeatRecheck = (await (await review(h,recheckInput,manualReview)).json()).task;
  assert.equal(repeatRecheck.leaseId,recheckedTask.leaseId,'same-run request retry resumes the same review');
  const completedRecheck = await review(h,proof(recheckedTask),manualReview); assert.equal(completedRecheck.status,200);
  assert.equal((await completedRecheck.json()).job.state,'available');
  const alreadyReviewedWrites = h.writes.length;
  assert.equal((await (await review(h,recheckInput,manualReview)).json()).task,null);
  assert.equal(h.writes.length,alreadyReviewedWrites,'available originals are not reopened');
  h = await create(); await enqueue(h); const corruptedTask = await claim(h); await upload(h,corruptedTask); const corruptedCandidate = (await (await review(h,{action:'claim'})).json()).task;
  h.values.set('library:muse-candidate:' + hash(original),Buffer.from('corrupt')); await error(await review(h,proof(corruptedCandidate)),502,'library_integrity'); assert(!h.values.has('library:pdf:' + hash(original)));
  h = await create(); await enqueue(h); const conflictTask = await claim(h); await upload(h,conflictTask); const conflictCandidate = (await (await review(h,{action:'claim'})).json()).task;
  seed(h); await error(await review(h,proof(conflictCandidate)),409,'library_identity'); assert.deepEqual(h.values.get('library:pdf:' + hash(pdf)),pdf);
  h = await create({clock:{now:Date.now()}}); await enqueue(h); const expired = await claim(h); h.context.Date.now = () => Date.now() + 1300000;
  await error(await api(h,'receipt',{...identity(expired),state:'running'}),409,'muse_stale'); assert.equal((await (await api(h,'claim')).json()).task,null,'expired acquisitions are not redownloaded');
  const expiredLookup = await (await h.request('/api/library',{method:'GET'})).json(); assert.equal(expiredLookup.job.reason,'lease_expired'); assert(expiredLookup.job.message.includes('领取凭据已过期')); assert(!expiredLookup.job.nextCheckSeconds);
  const restoreWrites = h.writes.length, restoreCalls = h.calls.length;
  const restoreForm = await h.request('/api/muse/retry',{method:'GET',headers:{accept:'text/html'}});
  assert.equal(restoreForm.status,200); assert((await restoreForm.text()).includes('确认重新入队')); assert.equal(h.writes.length,restoreWrites); assert.equal(h.calls.length,restoreCalls);
  assert.equal((await h.request('/api/muse/retry',{passphrase:'wrong'})).status,403); assert.equal(h.writes.length,restoreWrites);
  const restored = await h.request('/api/muse/retry'); assert.equal(restored.status,202); const restoredJob = (await restored.json()).job;
  assert.notEqual(restoredJob.id,expired.taskId); assert.equal(restoredJob.state,'queued'); assert(h.calls.slice(restoreCalls).every(c => ['api.crossref.org','api.unpaywall.org','api.openalex.org'].includes(c.url.hostname)),'recover only rechecks open-access catalogues, never a publisher login');
  const restoreDedup = h.writes.length; assert.equal((await h.request('/api/muse/retry')).status,202); assert.equal(h.writes.length,restoreDedup,'double confirmation does not replace active job');
  await error(await api(h,'receipt',{...identity(expired),state:'running'}),409,'muse_stale');
  const resumed = await claim(h); assert.equal(resumed.taskId,restoredJob.id);
  const protectedWrites = h.writes.length; await h.request('/api/muse/retry'); assert.equal(h.writes.length,protectedWrites,'an active lease is never replaced');
  assert.equal((await upload(h,resumed)).status,200); const candidateWrites = h.writes.length; await h.request('/api/muse/retry'); assert.equal(h.writes.length,candidateWrites,'a verification candidate is never replaced');
  h = await create(); await enqueue(h); const pausedTask = await claim(h); await api(h,'receipt',{...identity(pausedTask),state:'failed'});
  h.values.set('library:attempt:' + doi,JSON.stringify({paused:true,error:'library_paused'}));
  await error(await h.request('/api/muse/retry'),423,'library_paused'); assert.equal((await (await api(h,'claim')).json()).task,null);
  h = await create(); await enqueue(h); const agentFailed = await claim(h); await api(h,'receipt',{...identity(agentFailed),state:'failed'});
  assert.equal((await (await h.request('/api/library',{method:'GET'})).json()).job.reason,'agent_failed');
  h = await create(); await enqueue(h); const runnerTask = await claim(h); await upload(h,runnerTask);
  const env = {GITHUB_EVENT_NAME:'workflow_dispatch',ACTIONS_ID_TOKEN_REQUEST_URL:'https://unit.actions.githubusercontent.com/token',ACTIONS_ID_TOKEN_REQUEST_TOKEN:'synthetic-runtime-token'},logs = [];
  const http = async (url,init) => {
    if (new URL(url).hostname === 'unit.actions.githubusercontent.com') { assert.equal(new URL(url).searchParams.get('audience'),reviewUrl); return Response.json({value:await token(h,reviewUrl,'muse-review.yml')}); }
    return h.context.worker.fetch(new Request(url,init),h.env);
  };
  assert.equal(await runReview(env,http,async (bytes,t) => {assert.deepEqual(bytes,original);return {verified:true,pages:13,method:'dual_parser_all_pages_title_doi',sha256:t.sha256,bytes:t.bytes};},x => logs.push(x),async () => {}),1);
  assert(!logs.join('').includes(secret)); assert(!logs.join('').includes('synthetic-runtime-token')); assert(!logs.join('').includes('Bearer'));
  assert.equal(JSON.parse(h.values.get('library:drive:' + hash(original))).driveFileId,'syntheticDriveFileId12345','a Muse delivery already in Drive is not archived twice');
  for (const event of ['push','schedule']) {
    await assert.rejects(runReview({...env,GITHUB_EVENT_NAME:event,MUSE_RECHECK_DOI:doi},async () => {throw new Error('unexpected network');}),/invalid_recheck/);
  }
  await assert.rejects(runReview({...env,MUSE_RECHECK_DOI:'https://invalid.test/doi'},async () => {throw new Error('unexpected network');}),/invalid_recheck/);
  h = await create(); await enqueue(h); const selectedAcquisition = await claim(h); await upload(h,selectedAcquisition);
  const selectedReview = (await (await review(h,{action:'claim'})).json()).task;
  await review(h,{...proof(selectedReview),result:'rejected',pages:13});
  const selectedHttp = async (url,init) => {
    if (new URL(url).hostname === 'unit.actions.githubusercontent.com') return Response.json({value:await token(h,reviewUrl,'muse-review.yml',{event_name:'workflow_dispatch'})});
    const payload = init.body && JSON.parse(init.body);
    assert(payload?.action !== 'claim','selected maintenance never claims an unrelated original');
    return h.context.worker.fetch(new Request(url,init),h.env);
  };
  assert.equal(await runReview({...env,MUSE_RECHECK_DOI:doi},selectedHttp,async (bytes,t) => {
    assert.equal(t.doi,doi); assert.deepEqual(bytes,original);
    return {verified:true,pages:13,method:'dual_parser_all_pages_title_doi',sha256:t.sha256,bytes:t.bytes};
  },x => logs.push(x),async () => {}),1);
  assert.equal(JSON.parse(h.values.get('library:muse-job:' + doi)).state,'available');
  h = await create(); await enqueue(h); const versionTask = await claim(h); await upload(h, versionTask);
  const versionCandidate = (await (await review(h,{action:'claim'})).json()).task;
  await error(await review(h,{...proof(versionCandidate), version:'draft'}),400,'muse_bad_request');
  const proofDone = await review(h,{...proof(versionCandidate), version:'proof'});
  assert.equal(proofDone.status,200);
  assert.equal(JSON.parse(h.values.get('library:muse-job:' + doi)).verification.version,'proof');
  assert.equal(JSON.parse(h.values.get('library:paper:' + doi)).paper.fulltextVersion,'proof');
  assert.equal((await (await h.request('/api/library',{method:'GET'})).json()).paper.fulltextVersion,'proof');
  h = await create(); await enqueue(h); const publishedTask = await claim(h); await upload(h, publishedTask);
  const publishedCandidate = (await (await review(h,{action:'claim'})).json()).task;
  assert.equal((await review(h,{...proof(publishedCandidate), version:'published'})).status,200);
  assert.equal(JSON.parse(h.values.get('library:muse-job:' + doi)).verification.version,'published');
  assert.equal(JSON.parse(h.values.get('library:paper:' + doi)).paper.fulltextVersion, undefined);
  h = await create(); await enqueue(h); await upload(h, await claim(h));
  const runnerLogs = [];
  const runnerHttp = async (url, init) => {
    if (new URL(url).hostname === 'unit.actions.githubusercontent.com') return Response.json({value: await token(h, reviewUrl, 'muse-review.yml')});
    return h.context.worker.fetch(new Request(url, init), h.env);
  };
  assert.equal(await runReview(env, runnerHttp, async (_bytes, t) => ({verified:true, pages:4, method:'dual_parser_all_pages_title_doi', sha256:t.sha256, bytes:t.bytes, version:'accepted'}), line => runnerLogs.push(line), async () => {}), 1);
  assert(runnerLogs.some(line => line.includes('"version":"accepted"')));
  assert.equal(JSON.parse(h.values.get('library:paper:' + doi)).paper.fulltextVersion, 'accepted');
  h = await create(); await enqueue(h); await upload(h, await claim(h));
  await assert.rejects(runReview(env, runnerHttp, async (_bytes, t) => ({verified:true, pages:4, method:'dual_parser_all_pages_title_doi', sha256:t.sha256, bytes:t.bytes, version:'draft'}), () => {}, async () => {}), /invalid_verification/);
  for (const changes of [{aud:'https://learn.dryz.info/api/fulltext-import'},{event_name:'pull_request'},{repository_id:'2'},{workflow_ref:'dodoxiaxia/xinzhi/.github/workflows/fulltext.yml@refs/heads/main'}]) {
    h = await create(); await error(await review(h,{action:'claim'},{claims:changes}),401,'job_auth'); assert.equal(h.reads.length,0);
  }
  h = await create(); const immutableClaim = await review(h,{action:'claim'},{claims:{sub:'repo:dodoxiaxia@214921265/xinzhi@1397425558:ref:refs/heads/main'}});
  assert.equal(immutableClaim.status,200); assert.equal((await immutableClaim.json()).task,null);

  // A verifying original whose paper is still manual_needed is claimable. That pair is the normal state after upload.
  h = await create(); await enqueue(h); await upload(h, await claim(h));
  assert.equal(JSON.parse(h.values.get('library:paper:' + doi)).paper.fulltextStatus, 'manual_needed');
  const manualBody = await (await review(h, {action:'claim'})).json();
  assert.equal(manualBody.task.doi, doi);
  assert.equal(manualBody.removed, 0);
  assert.equal(manualBody.more, false);

  // Regression: the first page is entirely stale pointers. Claim pages past them, deletes the ones that do not
  // name the current verifying task, and still leases the manual_needed original behind them.
  h = await create(); await enqueue(h); await upload(h, await claim(h));
  const buriedJob = JSON.parse(h.values.get('library:muse-job:' + doi));
  const staleKeys = [];
  for (let i = 0; i < 10; i++) {
    const key = 'library:muse-review:0-stale-' + String(i).padStart(2, '0');
    staleKeys.push(key);
    const staleId = '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
    h.values.set(key, JSON.stringify(i < 5 ? {doi:'10.1000/gone.' + i, id:staleId} : {doi, id:staleId}));
  }
  h.values.set('library:muse-review:0-unread', 'null');
  const buried = await (await review(h, {action:'claim'})).json();
  assert.equal(buried.task.taskId, buriedJob.id);
  assert.equal(buried.removed, 10);
  assert.equal(buried.more, false);
  for (const key of staleKeys) assert.equal(h.values.has(key), false, key);
  assert.equal(h.values.has('library:muse-review:0-unread'), true, 'a listed key with no value is not deleted');
  assert.equal(h.values.has('library:muse-review:' + buriedJob.id), true);

  // An active review lease is left in place. The next verifying original is still claimed.
  h = await create(); await enqueue(h); await upload(h, await claim(h));
  const later = JSON.parse(h.values.get('library:muse-job:' + doi));
  assert(later.id > '00000000-0000-4000-8000-0000000000aa');
  const leaseDoi = '10.1000/leased.review', leaseJobId = '00000000-0000-4000-8000-0000000000aa', leaseAt = h.context.Date.now() - 1000;
  const leaseJob = {...later, id:leaseJobId, doi:leaseDoi, createdAt:leaseAt, updatedAt:leaseAt, receivedAt:leaseAt,
    queueKey:'library:muse-queue:' + String(leaseAt).padStart(13, '0') + ':' + leaseJobId,
    reviewOwner:'repo:dodoxiaxia/xinzhi:ref:refs/heads/main', reviewLeaseId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', reviewLeaseUntil:h.context.Date.now() + 600000};
  h.values.set('library:muse-job:' + leaseDoi, JSON.stringify(leaseJob));
  h.values.set('library:muse-review:' + leaseJobId, JSON.stringify({doi:leaseDoi, id:leaseJobId}));
  h.values.set('library:paper:' + leaseDoi, JSON.stringify({version:1, paper:{id:'doi-' + hash(leaseDoi).slice(0, 16), doi:leaseDoi, title:'Leased synthetic review', journal:'Heart', authors:['Jane Doe'], date:'2026-10-07', datePrecision:'day', dateBasis:'Crossref published-online', ingestedAt:'2026-10-07T04:00:00Z', metadataStatus:'external_bibliography_checked', fulltextStatus:'manual_needed'}}));
  const leasedClaim = await (await review(h, {action:'claim'})).json();
  assert.equal(leasedClaim.task.taskId, later.id);
  assert.equal(leasedClaim.skipped, 1);
  assert.equal(h.values.has('library:muse-review:' + leaseJobId), true, 'a live review lease is not deleted');

  // A long run of stale pointers stays inside the KV operation cap and reports that the prefix is unfinished.
  h = await create(); await enqueue(h); await upload(h, await claim(h));
  const cappedJob = JSON.parse(h.values.get('library:muse-job:' + doi));
  for (let i = 0; i < 80; i++) h.values.set('library:muse-review:0-bulk-' + String(i).padStart(3, '0'), JSON.stringify({doi:'10.1000/bulk.' + i, id:'00000000-0000-4000-8000-' + String(i).padStart(12, '0')}));
  const before = {reads:h.reads.length, lists:h.lists.length};
  const capped = await (await review(h, {action:'claim'})).json();
  const spent = (h.reads.length - before.reads) + (h.lists.length - before.lists) + capped.removed;
  assert.equal(capped.task, null);
  assert.equal(capped.more, true);
  assert(capped.removed > 0 && capped.removed < 80);
  assert(spent <= 240, 'one claim stays within the KV operation cap: ' + spent);
  assert(spent < 1000);
  let found = capped;
  for (let n = 0; n < 8 && !found.task; n++) found = await (await review(h, {action:'claim'})).json();
  assert.equal(found.task.taskId, cappedJob.id);
  assert.equal([...h.values.keys()].some(key => key.startsWith('library:muse-review:0-bulk-')), false);

  // The hourly audit rewrites a missing review pointer for a verifying task, and does not write when self-heal is off.
  h = await create(); await enqueue(h); await upload(h, await claim(h));
  const pointerJob = JSON.parse(h.values.get('library:muse-job:' + doi));
  h.values.delete('library:muse-review:' + pointerJob.id);
  let cursor = '', reviewRepaired = 0;
  for (let n = 0; n < 8; n++) {
    const report = await (await review(h, cursor ? {action:'index-audit', cursor} : {action:'index-audit'})).json();
    assert.equal(report.ok, true);
    reviewRepaired += report.reviewRepaired || 0;
    if (report.ready === false) { cursor = ''; continue; }
    if (report.done) break;
    cursor = report.cursor;
  }
  assert(reviewRepaired >= 1);
  assert.deepEqual(JSON.parse(h.values.get('library:muse-review:' + pointerJob.id)), {doi, id:pointerJob.id});
  h.values.delete('library:muse-review:' + pointerJob.id);
  h.env.MACHINE_INDEX_SELF_HEAL = 'off';
  cursor = '';
  let reviewMissing = 0, reviewRepairedOff = 0;
  for (let n = 0; n < 8; n++) {
    const report = await (await review(h, cursor ? {action:'index-audit', cursor} : {action:'index-audit'})).json();
    reviewMissing += report.reviewMissing || 0;
    reviewRepairedOff += report.reviewRepaired || 0;
    if (report.ready === false) { cursor = ''; continue; }
    if (report.done) break;
    cursor = report.cursor;
  }
  assert(reviewMissing >= 1);
  assert.equal(reviewRepairedOff, 0);
  assert.equal(h.values.has('library:muse-review:' + pointerJob.id), false);

  const emptyLogs = [];
  let emptyClaims = 0;
  const emptyHttp = async (url, init) => {
    if (new URL(url).hostname === 'unit.actions.githubusercontent.com') return Response.json({value:'synthetic.oidc.token'});
    if (!init || init.method === 'GET') return Response.json({ok:false, error:'muse_bad_request', protocolVersion:3}, {status:405});
    emptyClaims++;
    const input = JSON.parse(init.body);
    if (input.action !== 'claim') throw new Error('unexpected');
    if (emptyClaims === 1) return Response.json({ok:true, task:null, skipped:0, removed:12, more:true});
    return Response.json({ok:true, task:null, skipped:4, removed:0, more:false});
  };
  const emptyEnv = {GITHUB_EVENT_NAME:'schedule', ACTIONS_ID_TOKEN_REQUEST_URL:'https://unit.actions.githubusercontent.com/token', ACTIONS_ID_TOKEN_REQUEST_TOKEN:'synthetic-runtime-token'};
  assert.equal(await runReview(emptyEnv, emptyHttp, async () => { throw new Error('no original'); }, line => emptyLogs.push(line), async () => {}), 0);
  assert.equal(emptyClaims, 2, 'a claim that deleted stale pointers and did not finish the prefix is asked again');
  assert(emptyLogs.some(line => line.startsWith('::warning::') && line.includes('跳过 4') && line.includes('清理 12')));
  assert.equal(JSON.parse(emptyLogs.at(-1)).processed, 0);

  console.log('Muse: protected polling, ownership, bounded original upload, independent OIDC verification, quarantine and cache passed');
})().catch(error => {console.error(error);process.exitCode = 1;}).then(() => require('./test_machine_identity.cjs')); // runs after this file: both share one OIDC test key pair
