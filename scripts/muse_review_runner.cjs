'use strict';
const {identityToken} = require('./fulltext_queue_runner.cjs');
const {readJson,ready,serviceError,failureLog} = require('./fulltext_import_runner.cjs');
const fs = require('fs/promises'),path = require('path'),os = require('os'),crypto = require('crypto');
const {promisify} = require('util'),execFile = promisify(require('child_process').execFile);
const ENDPOINT = 'https://learn.dryz.info/api/muse/review';
const CLAIM_IDLE_POLLS = 9, CLAIM_IDLE_MS = 15000;
// muse-review.yml gives the job 20 minutes. The index audit after this loop needs up to ~4 of them against a website that reads its
// records one at a time, about one when the website reads them in parallel.
// No new claim starts after CLAIM_BUDGET_MS, whatever MUSE_REVIEW_MAX_TASKS says; an unfinished lease expires and the next run takes it.
const REVIEW_MAX_TASKS_DEFAULT = 20, REVIEW_MAX_TASKS_CEILING = 50, CLAIM_BUDGET_MS = 360000;
function reviewLimit(env) {
  const raw = typeof env.MUSE_REVIEW_MAX_TASKS === 'string' ? env.MUSE_REVIEW_MAX_TASKS.trim() : '';
  if (!raw) return REVIEW_MAX_TASKS_DEFAULT;
  if (!/^\d{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > REVIEW_MAX_TASKS_CEILING) throw new Error('invalid_review_limit');
  return Number(raw);
}
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const RELEASE_METHOD = 'dual_parser_title_manual_release', FULL_METHOD = 'dual_parser_all_pages_title_doi';
const PDF_VERSIONS = ['published', 'accepted', 'proof', 'preprint'];
function validRelease(release, sha256) {
  return !!release && typeof release === 'object' && !Array.isArray(release) && release.sha256 === sha256
    && typeof release.by === 'string' && Number.isSafeInteger(release.at) && typeof release.reason === 'string'
    && JSON.stringify(release.skipped) === JSON.stringify(['doi_in_fulltext']);
}
async function verifyOriginal(bytes, task) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(),'xinzhi-muse-'));
  try {
    const file = path.join(directory,'original.pdf');
    await fs.writeFile(file,bytes,{mode:0o600});
    const args = [path.join(__dirname,'muse_pdf_verifier.py'),file,'--doi',task.doi,'--title',task.title];
    // A task released through hold-review skips only the DOI-in-full-text check; the verifier also pins the file to the released hash.
    if (task.release) args.push('--released-sha256',task.release.sha256);
    const result = await execFile('python3',args,{timeout:90000,maxBuffer:8192});
    return JSON.parse(result.stdout);
  } finally { await fs.rm(directory,{recursive:true,force:true}); }
}
async function runReview(env = process.env, http = fetch, verify = verifyOriginal, log = console.log, wait = ms => new Promise(r => setTimeout(r,ms)), now = Date.now) {
  const recheckDoi = typeof env.MUSE_RECHECK_DOI === 'string' ? env.MUSE_RECHECK_DOI.trim().toLowerCase() : '';
  if (env.MUSE_RECHECK_DOI && (typeof env.MUSE_RECHECK_DOI !== 'string' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch'
      || !/^10\.\d{4,9}\/[\x21-\x7e]{1,200}$/.test(recheckDoi) || /[<>?#@\\]/.test(recheckDoi))) throw new Error('invalid_recheck');
  const limit = recheckDoi ? 1 : reviewLimit(env);
  await ready(ENDPOINT,'muse_bad_request',http,wait);
  const started = now();
  const call = async (input, binary = false) => {
    const token = await identityToken(env,http,ENDPOINT);
    const response = await http(ENDPOINT,{method:'POST',redirect:'error',signal:AbortSignal.timeout(90000),
      headers:{authorization:'Bearer ' + token,'content-type':'application/json','user-agent':'XinZhiMuseVerifier/1.0'},body:JSON.stringify(input)});
    if (binary && response.ok && response.headers.get('content-type') === 'application/pdf') {
      const chunks = []; let size = 0;
      for await (const chunk of response.body) { size += chunk.length; if (size > 20 * 1024 * 1024) throw new Error('invalid_candidate'); chunks.push(chunk); }
      return Buffer.concat(chunks,size);
    }
    const body = await readJson(response);
    if (!response.ok || body.ok !== true) {
      const error = serviceError(response.status === 503 && ['muse_sync_pending','library_sync_pending'].includes(body.error) ? 'review_sync_pending' : 'review_unavailable',response,body,token,ENDPOINT,'muse-review.yml');
      throw error;
    }
    if (binary) throw new Error('invalid_candidate');
    return body;
  };
  let processed = 0, idle = 0, outOfTime = false, skipped = 0, removed = 0, pending = false, continuations = 0;
  // A run the website dispatches right after an upload can start before Cloudflare KV shows the new
  // candidate (list and read are eventually consistent), so it used to find nothing and exit while
  // the upload waited for the late hourly schedule. A dispatched run therefore keeps asking for
  // about two minutes after the last candidate; the website coalesces dispatches inside 60 seconds,
  // so every upload falls inside some run's window. Scheduled and recheck runs never wait.
  const patient = !recheckDoi && env.GITHUB_EVENT_NAME === 'workflow_dispatch';
  for (let n = 0; n < limit; n++) {
    if (now() - started >= CLAIM_BUDGET_MS) { outOfTime = true; break; }
    const claimed = await call(recheckDoi ? {action:'recheck',doi:recheckDoi} : {action:'claim'}), task = claimed.task;
    if (Number.isSafeInteger(claimed.skipped) && claimed.skipped >= 0) skipped += claimed.skipped;
    if (Number.isSafeInteger(claimed.removed) && claimed.removed >= 0) removed += claimed.removed;
    if (task === null) {
      // Stale pointers were deleted and the prefix is not finished. Ask again; this is not an idle poll.
      if (claimed.more === true && Number.isSafeInteger(claimed.removed) && claimed.removed > 0 && continuations < 30) { continuations++; n--; continue; }
      if (patient && idle < CLAIM_IDLE_POLLS) { idle++; n--; await wait(CLAIM_IDLE_MS); continue; }
      if (claimed.more === true) pending = true;
      break;
    }
    idle = 0;
    if (!task || typeof task.doi !== 'string' || !/^10\.\d{4,9}\/[\x21-\x7e]{1,200}$/.test(task.doi) || /[<>?#@\\]/.test(task.doi)
        || task.doi !== task.doi.toLowerCase() || (recheckDoi && task.doi !== recheckDoi) || typeof task.title !== 'string' || !task.title || task.title.length > 800
        || !uuid.test(task.taskId || '') || !uuid.test(task.leaseId || '') || !/^[a-f0-9]{64}$/.test(task.sha256 || '')
        || !Number.isInteger(task.bytes) || task.bytes < 51200 || task.bytes > 20 * 1024 * 1024
        || (Object.hasOwn(task,'release') && !validRelease(task.release,task.sha256))) throw new Error('invalid_candidate');
    const identity = {taskId:task.taskId,doi:task.doi,leaseId:task.leaseId};
    const bytes = await call({action:'bytes',...identity},true);
    if (bytes.length !== task.bytes || crypto.createHash('sha256').update(bytes).digest('hex') !== task.sha256) throw new Error('invalid_candidate');
    let proof;
    try { proof = await verify(bytes,task); }
    catch { proof = {verified:false,pages:0,sha256:task.sha256,bytes:task.bytes,method:task.release ? RELEASE_METHOD : FULL_METHOD}; }
    // The method must match how the verifier was called; a verified manual release must name the one check it skipped, nothing else may.
    const skippedOk = task.release && proof && proof.verified ? JSON.stringify(proof.skipped) === JSON.stringify(['doi_in_fulltext']) : !proof || !Object.hasOwn(proof,'skipped');
    const version = proof && PDF_VERSIONS.includes(proof.version) ? proof.version : '';
    if (!proof || proof.sha256 !== task.sha256 || proof.bytes !== task.bytes || proof.method !== (task.release ? RELEASE_METHOD : FULL_METHOD) || !skippedOk
        || typeof proof.verified !== 'boolean' || !Number.isInteger(proof.pages) || proof.pages < 0 || proof.pages > 200 || (proof.verified && proof.pages < 1)
        || (Object.hasOwn(proof, 'version') && !version)) throw new Error('invalid_verification');
    const reason = !proof.verified && ['invalid_pdf','invalid_identity','identity_mismatch'].includes(proof.reason) ? proof.reason : '';
    const input = {action:'complete',...identity,result:proof.verified ? 'verified' : 'rejected',sha256:proof.sha256,bytes:proof.bytes,pages:proof.pages,method:proof.method,...(version ? {version} : {}),...(task.release && proof.verified ? {skipped:proof.skipped} : {}),...(reason ? {reason} : {})};
    let done;
    for (let retry = 0; retry < 3; retry++) {
      try { done = await call(input); break; }
      catch (error) { if (error.message !== 'review_sync_pending' || retry === 2) throw error; await wait(30000); }
    }
    if (done.job?.doi !== task.doi || done.job.id !== task.taskId || done.job.state !== (proof.verified ? 'available' : 'review') || done.archive?.complete !== false) throw new Error('invalid_verification');
    processed++;
    log(JSON.stringify({doi:task.doi,status:done.job.state,pages:proof.pages,archiveComplete:false,...(version ? {version} : {}),...(reason ? {reason} : {})}));
  }
  if (processed === 0 && (skipped > 0 || removed > 0 || pending)) log('::warning::原件核验：本次没有领到任务（跳过 ' + skipped + '，清理 ' + removed + (pending ? '，队列还没扫完' : '') + '）');
  log(JSON.stringify({processed,limit,...(skipped ? {skipped} : {}),...(removed ? {removed} : {}),...(pending ? {more:true} : {}),...(outOfTime ? {stopped:'time_budget'} : {}),scope:'uploaded_originals_only'}));
  return processed;
}
// Compares the website's job records with its machine candidate index and repairs the gap (the website decides whether it may repair).
// Run after the review loop, with the same OIDC identity; no machine token. A mismatch is a warning annotation; one that is still there
// after the website's repair (or when repair is off) fails the run so the red job is the alert. An older website that does not know the
// action answers 400 muse_bad_request: that is a warning only, because a push run can start before the new code is deployed.
// The audit is two independent scans: the job records (from no cursor) and the paper records, which the website starts at the cursor
// AUDIT_PAPER_CURSOR, where the job scan hands over. Both run side by side; the job scan stops at that hand-over so no paper is counted
// twice. AUDIT_REQUEST_CAP counts the requests of both scans together.
const AUDIT_PAPER_CURSOR = 'p:', AUDIT_REQUEST_CAP = 40;
async function runIndexAudit(env = process.env, http = fetch, log = console.log) {
  const totals = {scanned:0,candidates:0,missing:0,stale:0,extra:0,repaired:0};
  const orphanDois = [];
  let chunks = 0, indexed = null, building = false, repair = true, orphans = 0, papers = 0, skipped = false, stop = false;
  let reviewMissing = 0, reviewRepaired = 0, sawReview = false;
  const scan = async (cursor, jobs) => {
    while (chunks < AUDIT_REQUEST_CAP && !stop) {
      chunks++;
      const token = await identityToken(env,http,ENDPOINT);
      const response = await http(ENDPOINT,{method:'POST',redirect:'error',signal:AbortSignal.timeout(90000),
        headers:{authorization:'Bearer ' + token,'content-type':'application/json','user-agent':'XinZhiMuseVerifier/1.0'},body:JSON.stringify(cursor ? {action:'index-audit',cursor} : {action:'index-audit'})});
      const body = await readJson(response);
      if (response.status === 400 && body.error === 'muse_bad_request') { skipped = stop = true; return true; }
      if (!response.ok || body.ok !== true) throw serviceError('index_audit_unavailable',response,body,token,ENDPOINT,'muse-review.yml');
      for (const key of Object.keys(totals)) if (!Number.isSafeInteger(body[key]) || body[key] < 0) throw new Error('invalid_index_audit');
      // Orphans: papers a cut-off registration left without a task. Reported only; the website never creates the task from here.
      if (!Number.isSafeInteger(body.orphans) || body.orphans < 0 || !Number.isSafeInteger(body.papers) || body.papers < 0
          || !Array.isArray(body.orphanDois) || body.orphanDois.length > 20 || body.orphanDois.some(doi => typeof doi !== 'string' || !/^10\.\d{4,9}\/[\x21-\x7e]{1,200}$/.test(doi))) throw new Error('invalid_index_audit');
      for (const key of Object.keys(totals)) totals[key] += body[key];
      if (Number.isSafeInteger(body.reviewMissing) && body.reviewMissing >= 0) { sawReview = true; reviewMissing += body.reviewMissing; }
      if (Number.isSafeInteger(body.reviewRepaired) && body.reviewRepaired >= 0) reviewRepaired += body.reviewRepaired;
      orphans += body.orphans; papers += body.papers;
      for (const doi of body.orphanDois) if (orphanDois.length < 20) orphanDois.push(doi);
      if (jobs) { if (indexed === null) indexed = body.indexed; repair = body.repair === true; }
      if (body.ready === false) { building = true; return true; }
      if (body.done === true) return true;
      if (typeof body.cursor !== 'string' || !body.cursor || body.cursor.length > 512) throw new Error('invalid_index_audit');
      if (jobs && body.cursor === AUDIT_PAPER_CURSOR) return true;
      cursor = body.cursor;
    }
    return skipped;
  };
  const halt = error => { stop = true; throw error; };
  const scans = await Promise.allSettled([scan('',true).catch(halt),scan(AUDIT_PAPER_CURSOR,false).catch(halt)]);
  const failure = scans.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  if (skipped) { log('::warning::索引核对：网站尚未部署 index-audit，本次跳过'); return {skipped:true}; }
  const finished = scans.every(result => result.value === true);
  const mismatch = totals.missing + totals.stale + totals.extra;
  const summary = {indexAudit:{...totals,indexedBefore:indexed,requests:chunks,repair,...(building ? {building:true} : {}),mismatch,papers,orphans,orphanDois,...(sawReview ? {reviewMissing,reviewRepaired} : {})}};
  log(JSON.stringify(summary));
  if (building) log('::warning::索引核对：索引还在重建，本次未核对完');
  if (mismatch > 0) log('::warning::索引核对：索引条数与可领任务数对不上（漏 ' + totals.missing + '、过期 ' + totals.stale + '、多余 ' + totals.extra + '），已修复 ' + totals.repaired + ' 条');
  if (sawReview && reviewMissing > reviewRepaired) log('::warning::索引核对：有 ' + reviewMissing + ' 条核验中的任务缺少核验指针，已补 ' + reviewRepaired + ' 条');
  if (orphans > 0) log('::warning::索引核对：有 ' + orphans + ' 条只有题录、没有任务的孤儿记录（' + orphanDois.slice(0,10).join('、') + (orphans > 10 ? ' 等' : '') + '）。重发含它们的登记批次即可补建任务；核对本身不补建。');
  // The scan did not reach the end within the request cap: what was not compared is unknown, so this is a failure, not a pass.
  if (!finished) { log('::warning::索引核对：扫了 ' + chunks + ' 块还没扫完，本次核对不完整'); const error = new Error('index_audit_incomplete'); error.counts = totals; throw error; }
  if (mismatch > 0 && totals.repaired < mismatch) { const error = new Error('index_mismatch'); error.counts = totals; throw error; }
  return summary.indexAudit;
}
module.exports = {runReview,verifyOriginal,runIndexAudit,reviewLimit,REVIEW_MAX_TASKS_DEFAULT,CLAIM_BUDGET_MS};
if (require.main === module) (async () => {
  try { await runReview(); }
  catch (error) { console.error(failureLog(error,['invalid_recheck','invalid_review_limit','invalid_candidate','invalid_verification','review_sync_pending','website_not_ready','website_denied','oidc_unavailable','response_too_large','invalid_json_response'].includes(error.message) ? error.message : 'review_unavailable')); process.exitCode = 1; }
  // The index comparison also runs when the review step failed; a single-DOI recheck is only about that DOI.
  if (process.env.MUSE_RECHECK_DOI) return;
  try { await runIndexAudit(); }
  catch (error) {
    console.error(failureLog(error,['index_mismatch','index_audit_incomplete','invalid_index_audit','website_denied','oidc_unavailable','response_too_large','invalid_json_response'].includes(error.message) ? error.message : 'index_audit_unavailable'));
    // Only a gap that is still there after the repair fails the run; an audit that could not run (website busy) is a warning.
    if (error.message === 'index_mismatch' || error.message === 'index_audit_incomplete') process.exitCode = 1; else console.log('::warning::索引核对没有跑完，下一小时再核对');
  }
})();
