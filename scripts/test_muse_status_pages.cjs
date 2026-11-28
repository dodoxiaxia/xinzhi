'use strict';
// Reader-facing Muse task pages: every state shows where the task stopped, what to do next,
// and an available PDF is downloadable from the same page. Synthetic records only.
const assert = require('assert');
const {setup} = require('./test_fulltext_auth_helpers.cjs');
const doi = '10.1234/status.page', id = '0b3f6c1e-2a4d-4e8f-9c0b-1d2e3f4a5b6c', lease = '1b3f6c1e-2a4d-4e8f-9c0b-1d2e3f4a5b6c';
const html = async response => { assert(response.headers.get('content-type').startsWith('text/html')); return response.text(); };
(async () => {
  const h = await setup();
  const ctx = h.context, now = Date.now();
  const job = extra => ({version:1,id,doi,createdAt:now - 3600000,updatedAt:now - 60000,queueKey:'library:muse-queue:' + String(now - 3600000).padStart(13,'0') + ':' + id,...extra});
  const request = new Request('https://learn.dryz.info/api/acquire?doi=' + doi,{headers:{accept:'text/html'}});
  const paper = {doi,title:'Synthetic status page article'};

  // Every state: three fixed steps, ONE status sentence with an estimate, exactly ONE primary action, no loop copy.
  const primaries = page => (page.match(/class="primary"/g) || []).length + (/<form[^>]*>[\s\S]*?<button type="submit">/.test(page) ? 1 : 0);
  const noLoop = (page, name) => { for (const bad of ['回到网站搜索','查看任务','三端归档']) assert(!page.includes(bad), name + ' must not contain ' + bad); };
  const stepCount = page => (page.match(/<li[ >]/g) || []).length;

  const queued = await html(ctx.museResponse(request,job({state:'queued'}),paper));
  assert(queued.includes('不保证即时'), 'queued tasks never promise an imminent poll');
  assert(queued.includes('预计数小时内'));
  assert.equal(primaries(queued),1); assert(queued.includes('>刷新状态<')); assert.equal(stepCount(queued),3); noLoop(queued,'queued');
  assert(queued.includes('/api/muse/reader-upload?doi='), 'a plain text link still offers uploading a PDF you already have');
  assert(queued.includes('href="/?mode=library&amp;q=' + encodeURIComponent(doi) + '"'), 'footer navigation reopens this DOI on the site');

  const review = await html(ctx.museResponse(request,job({state:'review',leaseId:lease,leaseUntil:now - 1,driveFileId:'syntheticDriveFile01',verificationReason:'identity_mismatch'}),paper));
  assert(review.includes('>未取得<') && review.includes('核验没有通过') && review.includes('aria-current="step"'), 'a rejected task marks the step where it stopped');
  assert(review.includes('<li class="done">排队下载</li>'), 'the download step is done: the file arrived and then failed verification');
  assert.equal(primaries(review),1); assert(review.includes('>直接上传 PDF<')); noLoop(review,'review');
  assert(!review.includes('<form'), 'no download or resubmit form while under review');
  assert(review.includes('<!--han-->') && review.includes('原因 identity_mismatch'), 'the reason code lives only in the maintainer block');
  assert(!review.replace(/<!--han-->[\s\S]*?<!--\/han-->/g,'').includes('identity_mismatch'));

  const expired = await html(ctx.museResponse(request,job({state:'running',leaseId:lease,leaseUntil:now - 1}),paper));
  assert(expired.includes('>未取得<'));
  assert(expired.includes('href="/api/muse/retry?doi=')); assert.equal(primaries(expired),1); assert(expired.includes('>重新获取全文<')); noLoop(expired,'expired');

  const verifying = job({state:'verifying',source:'reader_upload',leaseId:lease,leaseUntil:now,receivedAt:now - 30000,sha256:'a'.repeat(64),bytes:60000,candidateKey:'library:muse-candidate:' + 'a'.repeat(64)});
  const hourly = await html(ctx.museResponse(request,verifying,paper));
  assert(hourly.includes('已收到你上传的 PDF，正在核验') && hourly.includes('等待下一轮核验')); assert.equal(primaries(hourly),1); assert.equal((hourly.match(/role="status"/g) || []).length,1); noLoop(hourly,'verifying hourly');
  require('vm').runInContext('museReviewInstant = true',ctx);
  const instant = await html(ctx.museResponse(request,verifying,paper));
  assert(instant.includes('核验通常几分钟内完成')); assert(!instant.includes('等待下一轮核验')); assert.equal(primaries(instant),1);
  assert.equal(ctx.musePublicJob(verifying).verificationMode,'immediate');
  const late = {...verifying,receivedAt:now - 700000};
  assert.equal(ctx.musePublicJob(late).verificationMode,'hourly','after ten minutes the task is honestly described as waiting for the hourly batch');
  assert(!Object.hasOwn(ctx.musePublicJob(late),'verificationExpectedAt'));
  require('vm').runInContext('museReviewInstant = false',ctx);

  const assertNoInternalHtmlEntry = (pageHtml, label) => {
    assert(!pageHtml.includes('/api/fulltext'), label + ' must not expose /api/fulltext');
    assert(!pageHtml.includes('/api/pdf'), label + ' must not expose /api/pdf');
    assert(!pageHtml.includes('download=1'), label + ' must not expose download=1');
    assert(!pageHtml.includes('获取、保存并下载 PDF'), label + ' must not expose download button');
    assert(!pageHtml.includes('type="password"'), label + ' must not render password input');
    for (const m of pageHtml.matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
      const target = m[1] ?? m[2] ?? m[3] ?? '';
      assert(!/\/api\/(?:fulltext|pdf)|download=1/i.test(target), label + ' <a href> must not target internal download: ' + target);
    }
    for (const m of pageHtml.matchAll(/<form\b[^>]*\baction\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
      const target = m[1] ?? m[2] ?? m[3] ?? '';
      assert(!/\/api\/(?:fulltext|pdf)|download=1/i.test(target), label + ' <form action> must not target internal download: ' + target);
    }
  };

  // Anonymous public available pages MUST NOT expose internal /api/fulltext, /api/pdf, or download=1 forms/links.
  const anonAvailable = await html(ctx.museResponse(request,job({state:'available'}),paper));
  assertNoInternalHtmlEntry(anonAvailable, 'anonymous available Muse page');
  assert(anonAvailable.includes('公开页仅提供出版社链接'));
  assert(anonAvailable.includes('https://doi.org/' + encodeURIComponent(doi).replace(/%2F/gi, '/')));
  assert(!anonAvailable.includes('http-equiv="refresh"')); noLoop(anonAvailable,'available anon');

  // Authenticated allowlisted member receives in-place /api/fulltext link (no password form).
  const authedAvailable = await html(ctx.museResponse(request,job({state:'available'}),paper,null,true));
  assert(authedAvailable.includes('href="/api/fulltext?doi=' + encodeURIComponent(doi) + '"'), 'authenticated available task links to Access-protected /api/fulltext in place');
  assert(!authedAvailable.includes('type="password"')); assert.equal(primaries(authedAvailable),1);
  assert(!authedAvailable.includes('http-equiv="refresh"')); noLoop(authedAvailable,'available authed');

  // Even with PDF_PASSPHRASE_ROLLBACK='true', no password form or internal download link is rendered for anonymous visitors.
  const noRollback = await html(ctx.museResponse(request,job({state:'available'}),paper,{PDF_PASSPHRASE_ROLLBACK:'true'},false));
  assert(!noRollback.includes('type="password"') && !noRollback.includes('/api/fulltext'));

  const abandoned = await html(ctx.museResponse(request,job({state:'abandoned'}),paper));
  assert(abandoned.includes('已确认不再获取') && !abandoned.includes('class="primary"'));

  const anonResult = await html(ctx.libraryResult(request,{...paper,fulltextStatus:'available'}));
  assertNoInternalHtmlEntry(anonResult, 'anon libraryResult');
  assert(anonResult.includes('公开页仅提供出版社链接'));
  assert(anonResult.includes('https://doi.org/' + encodeURIComponent(doi).replace(/%2F/gi, '/')));
  assert(!anonResult.includes('请约 1 分钟后再试'), 'a stored PDF is not described as still syncing');

  const authedResult = await html(ctx.libraryResult(request,{...paper,fulltextStatus:'available'},'',false,0,null,true));
  assert(authedResult.includes('href="/api/fulltext?doi=' + encodeURIComponent(doi) + '"'));
  assert(!authedResult.includes('type="password"'));

  // End-to-end anonymous GET /api/acquire?doi=... and GET /api/muse/request?doi=... on an available paper.
  h.values.set('library:paper:' + doi, JSON.stringify({version:1,paper:{id:'doi-' + 'a'.repeat(16),doi,title:paper.title,journal:'Heart',authors:['Jane Doe'],date:'2026-11-28',datePrecision:'day',dateBasis:'Crossref',ingestedAt:'2026-11-28T00:00:00Z',metadataStatus:'external_bibliography_checked',fulltextStatus:'available'},pdf:{key:'library:pdf:' + 'b'.repeat(64),sha256:'b'.repeat(64),size:100,source:'github'}}));
  h.values.set('library:muse-job:' + doi, JSON.stringify(job({state:'available'})));
  h.env.MUSE_FULLTEXT_ENABLED = 'true';
  h.env.MUSE_FULLTEXT_KEY = 'synthetic_muse_key_0123456789_abcdef';
  for (const routePath of ['/api/acquire?doi=' + encodeURIComponent(doi), '/api/muse/request?doi=' + encodeURIComponent(doi)]) {
    const res = await h.context.worker.fetch(new Request('https://learn.dryz.info' + routePath, {headers:{accept:'text/html'}}), h.env);
    assert.equal(res.status, 200);
    const body = await res.text();
    assertNoInternalHtmlEntry(body, 'end-to-end ' + routePath);
    assert(body.includes('https://doi.org/'));
    assert(body.includes('公开页仅提供出版社链接'));
  }
  console.log('Muse status pages: anonymous public-link-only, authenticated in-place download, no passphrase rollback, and return link passed.');
})().catch(error => { console.error(error); process.exit(1); });
