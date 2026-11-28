// Offline integration tests: Policy B Access + D1 audit, transitional rollback, disabled signed links, and fixture GitHub boundaries.
const fs = require('fs'), vm = require('vm'), assert = require('assert'), path = require('path');
const { webcrypto, createHash, generateKeyPairSync, createSign } = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const original = fs.readFileSync(path.join(__dirname, '../edge/_worker.js'), 'utf8');
const auditDdl = fs.readFileSync(path.join(__dirname, '../d1/pdf_download_audit.sql'), 'utf8');
const library = {
  article: '10.1000/exact',
  titled: { doi:'', title:'  Clinical, "quoted"\nSTRASSE study  ' },
  both: { doi:'10.1000/exact', title:'Do not use this fallback' },
  invalid: { doi:'not-a-doi', title:'Clinical, "quoted" STRASSE study' },
  columnPrefixed: { doi:'', title:'AI IN MEDICINE  Column Test Article' },
  columnPlain: { doi:'', title:'Column Test Article' },
  columnLowercase: { doi:'', title:'Ai in medicine Column Test Article' },
  columnUnknown: { doi:'', title:'NEWS Column Test Article' },
  columnDoi: { doi:'10.1000/exact', title:'AI IN MEDICINE Whatever the title says' }
};
const defaultPassphrase = 'synthetic-default-passphrase';
// The repository is public: no passphrase or digest may be baked into the Worker.
assert(!/PDF_DEFAULT_PASSPHRASE|[0-9a-f]{64}'/.test(original.slice(0, original.indexOf('async function pdfRead('))));
assert(!/CF_ACCESS_|pdfAuthorize/i.test(original));
assert(!/pdfLinkEnabled|pdfLinkSign|pdfLinkVerify|pdfLinkIssue|PDF_SIGNED_LINK/i.test(original), 'signed download links must be completely removed');
const readerPdf = original.slice(original.indexOf('async function handlePdf('), original.indexOf('const LIBRARY_PREFIX'));
assert(!/RS256|jwks|fulltextJobAuthorize/i.test(readerPdf), 'reader downloads verify Access via 04c-access-identity.js; OIDC belongs only to background tasks');
const source = original.replace('const PDF_LIBRARY = {};', 'const PDF_LIBRARY = ' + JSON.stringify(library) + ';').replace('export default {', 'globalThis.worker = {');
assert.notEqual(source, original);
const commit = 'a'.repeat(40), otherCommit = 'b'.repeat(40);
const repo = '/repos/dodoxiaxia/AI-';
const indexPath = '文献索引/文献索引.csv', pdfPath = '期刊/2026/测试 PDF.pdf';
const pdf = Buffer.from('%PDF-1.7\nSynthetic offline article\n%%EOF\n');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const blobSha = bytes => createHash('sha1').update(Buffer.from('blob ' + bytes.length + '\0')).update(bytes).digest('hex');
const columns = ['题名','DOI','期刊','实际出版日期','日期来源','当前路径','SHA256'];
const csvCell = value => /[,"\r\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
const csv = rows => '\uFEFF' + [columns, ...rows].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
const normalRow = ['精确匹配文章','https://doi.org/10.1000/EXACT','fixture','2026-10-07','fixture',pdfPath,sha256(pdf)];
const noDoiRow = ['Clinical, "quoted"\r\nStraße study','','fixture','','',pdfPath,sha256(pdf)];
const valid = 'synthetic-test-passphrase';
const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const accessJwk = { ...keyPair.publicKey.export({ format: 'jwk' }), kid: 'pdf-worker-key', alg: 'RS256', use: 'sig' };
const b64u = v => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
function signJwt(claims) {
  const unsigned = b64u({ alg: 'RS256', kid: accessJwk.kid }) + '.' + b64u(claims);
  return unsigned + '.' + createSign('RSA-SHA256').update(unsigned).sign(keyPair.privateKey).toString('base64url');
}
function createAuditDb(opts = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(auditDdl);
  const state = { throwQuery: !!opts.throwQuery, failResult: !!opts.failResult };
  const stmt = (sql, params = []) => ({
    bind(...bound) { return stmt(sql, bound); },
    async run() {
      if (state.throwQuery) throw new Error('synthetic audit write failure');
      if (state.failResult) return { success: false, meta: { changes: 0 } };
      const info = db.prepare(sql).run(...params);
      return { success: true, results: [], meta: { changes: Number(info.changes || 0) } };
    }
  });
  return {
    db, state,
    d1: { prepare(sql) { return stmt(sql, []); } },
    rows() { return db.prepare('SELECT id,ts_utc_ms,email_hash,paper_key,result_code,entry_type,ua_hash FROM pdf_download_audit ORDER BY id').all(); }
  };
}
const env = {
  PDF_DOWNLOAD_ENABLED: 'true',
  PDF_DOWNLOAD_PASSPHRASE: valid,
  GITHUB_LIBRARY_TOKEN: 'synthetic-secret-token',
  PDF_GITHUB_COMMIT: commit,
  ACCESS_TEAM_DOMAIN: 'fixture-team.cloudflareaccess.com',
  ACCESS_AUD: 'synthetic-pdf-aud',
  ACCESS_ALLOWED_EMAILS: 'reader@example.com',
  AUDIT_HASH_SALT: 'synthetic-audit-salt'
};
function harness(options = {}) {
  const calls = [], accessCalls = [];
  const auditWrap = options.noAuditDb ? null : createAuditDb(options.auditOpts);
  const fetch = async (url, init) => {
    const target = new URL(url);
    if (target.hostname === 'fixture-team.cloudflareaccess.com' && target.pathname === '/cdn-cgi/access/certs') {
      accessCalls.push({ url: target, init });
      assert.equal(init.redirect, 'manual');
      return options.jwksResponse ? options.jwksResponse(target, init) : Response.json({ keys: options.jwksKeys || [accessJwk] });
    }
    calls.push({ url:target, init });
    assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'manual');
    assert(!target.href.includes(valid)); assert(!JSON.stringify(init.headers).includes(valid)); assert(!init.body);
    if (target.hostname === 'raw.githubusercontent.com') {
      assert(!init.headers.authorization, 'GitHub token must never follow a private raw redirect');
      return options.rawResponse ? options.rawResponse(target, init) : new Response(pdf);
    }
    assert.equal(target.hostname, 'api.github.com');
    assert.equal(init.headers.authorization, 'Bearer synthetic-secret-token');
    if (target.pathname === repo + '/commits/main') return Response.json({ sha:options.commit || commit });
    const decodedPath = decodeURIComponent(target.pathname);
    assert.equal(target.searchParams.get('ref'), options.commit || commit, 'all file reads must be commit pinned');
    if (decodedPath === repo + '/contents/' + indexPath) return options.indexResponse ? options.indexResponse(target, init) : new Response(options.csv || csv([normalRow, noDoiRow]));
    assert.equal(decodedPath, repo + '/contents/' + (options.path || pdfPath), 'only the exactly selected PDF may be fetched');
    if (init.headers.accept === 'application/vnd.github+json') return Response.json(options.metadata || { type:'file', path:options.path || pdfPath, size:pdf.length, sha:blobSha(pdf) });
    assert.equal(init.headers.accept, 'application/vnd.github.raw+json');
    return options.pdfResponse ? options.pdfResponse(target, init) : new Response(options.pdf || pdf);
  };
  const timers = options.timeoutMs ? (callback, ms) => setTimeout(callback, Math.min(ms, options.timeoutMs)) : setTimeout;
  const context = vm.createContext({caches:options.caches, atob, btoa, URL, Response, Request, TextEncoder, TextDecoder, AbortController, setTimeout:timers, clearTimeout, Uint8Array, URLSearchParams, crypto:webcrypto, fetch, console });
  vm.runInContext(source, context);
  const fullEnv = { ...env, ...(auditWrap ? { PDF_AUDIT_DB: auditWrap.d1 } : {}) };
  const token = (claims = {}) => {
    const nowSec = Math.floor(Date.now() / 1000);
    return signJwt({ iss: 'https://fixture-team.cloudflareaccess.com', aud: 'synthetic-pdf-aud', email: 'reader@example.com', iat: nowSec - 10, nbf: nowSec - 10, exp: nowSec + 300, ...claims });
  };
  const request = async (passphrase, changes = {}, url = 'https://site.test/api/pdf?id=article', headers = {}, rawBody, accessJwt) => {
    const hdrs = { 'content-type':'application/x-www-form-urlencoded', ...headers };
    if (accessJwt !== null && !Object.prototype.hasOwnProperty.call(hdrs, 'cf-access-jwt-assertion')) {
      hdrs['cf-access-jwt-assertion'] = accessJwt || token();
    }
    const body = rawBody === undefined ? (passphrase === null ? '' : new URLSearchParams({ passphrase: passphrase || '' }).toString()) : rawBody;
    return context.worker.fetch(new Request(url, { method:'POST', headers: hdrs, body }), { ...fullEnv, ...changes });
  };
  const get = async (changes = {}, url = 'https://site.test/api/pdf?id=article', headers = {}, accessJwt) => {
    const hdrs = { ...headers };
    if (accessJwt !== null && !Object.prototype.hasOwnProperty.call(hdrs, 'cf-access-jwt-assertion')) {
      hdrs['cf-access-jwt-assertion'] = accessJwt || token();
    }
    return context.worker.fetch(new Request(url, { headers: hdrs }), { ...fullEnv, ...changes });
  };
  return { context, calls, accessCalls, auditWrap, token, request, get, env: fullEnv };
}
async function error(result, status, code) {
  assert.equal(result.status, status);
  const body = await result.text();
  assert(!body.includes('synthetic-secret-token')); assert(!body.includes(pdfPath)); assert(!body.includes(valid)); assert(!body.includes(defaultPassphrase));
  const parsed = JSON.parse(body); assert.equal(parsed.ok, false); assert.equal(parsed.error, code);
  assert.equal(result.headers.get('cache-control'), 'no-store');
}
const githubCalls = h => h.calls.filter(call => call.url.hostname === 'api.github.com');

(async () => {
  // Policy B default: anonymous GET/POST fail-closed (no password form, no ID probing); Access + D1 audit required.
  let h = harness();
  await error(await h.get({ PDF_DOWNLOAD_ENABLED: undefined, GITHUB_LIBRARY_TOKEN: undefined }, undefined, {}, null), 403, 'login_required');
  await error(await h.get({}, 'https://site.test/api/pdf?id=unknown', {}, null), 403, 'login_required');
  const anonHtml = await h.get({}, undefined, { accept: 'text/html' }, null);
  assert.equal(anonHtml.status, 403);
  const anonPage = await anonHtml.text();
  assert(!anonPage.includes('type="password"')); assert(!anonPage.includes('<form'));
  assert(anonPage.includes('内部访问验证'));
  assert.equal(h.calls.length, 0);
  assert.equal(h.auditWrap.rows().length, 3);
  assert(h.auditWrap.rows().every(r => r.email_hash === 'anon' && r.result_code === 'login_required'));

  // Missing audit configuration fails closed BEFORE PDF_LIBRARY or GitHub reads.
  h = harness({ noAuditDb: true });
  await error(await h.get(), 503, 'audit_unavailable');
  await error(await h.request(null, { AUDIT_HASH_SALT: '' }), 503, 'audit_unavailable');
  assert.equal(h.calls.length, 0);

  // Valid Access + audit: disabled/not_configured still fail with 503 and record audit rows.
  h = harness(); await error(await h.request(null, { PDF_DOWNLOAD_ENABLED:undefined }), 503, 'pdf_disabled');
  h = harness(); await error(await h.request(null, { GITHUB_LIBRARY_TOKEN:'' }), 503, 'pdf_not_configured');
  h = harness(); await error(await h.request(null, { PDF_GITHUB_COMMIT:'main' }), 503, 'pdf_not_configured');
  assert.equal(h.calls.length, 0);
  assert.equal(h.auditWrap.rows().length, 1);

  // Origin / Fetch-Site boundaries remain enforced on POST.
  for (const origin of ['https://attacker.example', 'null']) {
    h = harness(); await error(await h.request(null, {}, undefined, { origin }), 403, 'pdf_origin'); assert.equal(h.calls.length, 0);
    assert.equal(h.auditWrap.rows()[0].result_code, 'pdf_origin');
  }
  for (const site of ['cross-site', 'same-site']) {
    h = harness(); await error(await h.request(null, {}, undefined, { 'sec-fetch-site':site }), 403, 'pdf_origin'); assert.equal(h.calls.length, 0);
    assert.equal(h.auditWrap.rows()[0].result_code, 'pdf_origin');
  }
  h = harness(); assert.equal((await h.request(null, {}, undefined, { 'sec-fetch-site':'same-origin' })).status, 200);
  h = harness(); assert.equal((await h.request(null, {}, undefined, { origin:'https://site.test' })).status, 200);

  // Transitional rollback mode ONLY when Access is NOT configured and PDF_PASSPHRASE_ROLLBACK === 'true'.
  {
    const noAccess = { ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined, ACCESS_ALLOWED_EMAILS: undefined };
    h = harness();
    const initial = await h.get({ ...noAccess, PDF_PASSPHRASE_ROLLBACK: 'true', PDF_DOWNLOAD_ENABLED: undefined, GITHUB_LIBRARY_TOKEN: undefined }, undefined, {}, null);
    assert.equal(initial.status, 200); assert.equal(h.calls.length, 0);
    const initialPage = await initial.text();
    assert(initialPage.includes('method="post"')); assert(initialPage.includes('action="/api/pdf?id=article"')); assert(initialPage.includes('type="password"')); assert(initialPage.includes('autocomplete="current-password"'));
    assert(initialPage.includes('https://doi.org/10.1000/exact')); assert(!initialPage.includes(valid)); assert(!initialPage.includes(defaultPassphrase));
    assert.equal(initial.headers.get('referrer-policy'), 'same-origin');
    await error(await h.request(valid, { ...noAccess, PDF_PASSPHRASE_ROLLBACK: 'true', PDF_DOWNLOAD_PASSPHRASE: '' }, undefined, {}, undefined, null), 503, 'pdf_not_configured');
    await error(await h.request('wrong', { ...noAccess, PDF_PASSPHRASE_ROLLBACK: 'true' }, undefined, {}, undefined, null), 403, 'pdf_passphrase_invalid');
    const incorrect = await h.request('wrong', { ...noAccess, PDF_PASSPHRASE_ROLLBACK: 'true' }, undefined, { accept:'text/html' }, undefined, null);
    assert.equal(incorrect.status, 403); assert((await incorrect.text()).includes('请重新输入'));
    for (const body of ['passphrase=a&passphrase=b', 'passphrase=a&id=article', 'password=a', '', 'passphrase=a&repo=other']) {
      await error(await h.request(valid, { ...noAccess, PDF_PASSPHRASE_ROLLBACK: 'true' }, undefined, {}, body, null), 400, 'pdf_bad_form');
    }
    await error(await h.request(valid, { ...noAccess, PDF_PASSPHRASE_ROLLBACK: 'true' }, undefined, { 'content-type':'application/json' }, undefined, null), 415, 'pdf_content_type');
    await error(await h.request(valid, { ...noAccess, PDF_PASSPHRASE_ROLLBACK: 'true' }, undefined, {}, 'passphrase=' + 'a'.repeat(2048), null), 413, 'pdf_body_too_large');
    await error(await h.request(valid, { ...noAccess, PDF_PASSPHRASE_ROLLBACK: 'true' }, undefined, { 'content-length':'2049' }, undefined, null), 413, 'pdf_body_too_large');
    const store = new Map(), caches = { default:{ match:async key => store.has(key.url) ? new Response(store.get(key.url)) : undefined, put:async (key, response) => { store.set(key.url, await response.text()); } } };
    const ip = { 'cf-connecting-ip':'203.0.113.9' };
    h = harness({ caches });
    for (let i = 0; i < 10; i++) await error(await h.request('wrong-' + i, { ...noAccess, PDF_PASSPHRASE_ROLLBACK: 'true' }, undefined, ip, undefined, null), 403, 'pdf_passphrase_invalid');
    await error(await h.request(valid, { ...noAccess, PDF_PASSPHRASE_ROLLBACK: 'true' }, undefined, ip, undefined, null), 429, 'pdf_rate_limited');
    assert.equal((await h.request(valid, { ...noAccess, PDF_PASSPHRASE_ROLLBACK: 'true' }, undefined, { 'cf-connecting-ip':'203.0.113.10' }, undefined, null)).status, 200);
    // When Access IS configured, even PDF_PASSPHRASE_ROLLBACK='true' never accepts passphrase.
    await error(await h.request(valid, { PDF_PASSPHRASE_ROLLBACK: 'true' }, undefined, {}, undefined, null), 403, 'login_required');
  }

  // Successful GET and POST downloads under Policy B (with headers, bytes, GitHub calls, and D1 audit).
  h = harness(); const success = await h.get();
  assert.equal(success.status, 200); assert.equal(success.headers.get('content-type'), 'application/pdf');
  assert(success.headers.get('content-disposition').startsWith('attachment;')); assert(success.headers.get('content-disposition').includes("filename*=UTF-8''" + encodeURIComponent('精确匹配文章.pdf')));
  assert(success.headers.get('cache-control').includes('no-store')); assert.equal(success.headers.get('content-length'), String(pdf.length));
  assert.deepEqual(Buffer.from(await success.arrayBuffer()), pdf); assert.equal(githubCalls(h).length, 3);
  assert.equal(h.auditWrap.rows().length, 1);
  assert.equal(h.auditWrap.rows()[0].result_code, 'success');
  assert.equal(h.auditWrap.rows()[0].entry_type, 'GET:/api/pdf');
  assert.equal(h.auditWrap.rows()[0].paper_key, 'doi:10.1000/exact');

  h = harness({ commit:otherCommit }); assert.equal((await h.request(null, { PDF_GITHUB_COMMIT:undefined })).status, 200); assert.equal(githubCalls(h).length, 4);
  h = harness(); assert.equal((await h.request(null, {}, 'https://site.test/api/pdf?id=titled')).status, 200, 'no DOI uses exact Unicode case-folded title with quoted comma and embedded newline');
  assert.equal(h.auditWrap.rows()[0].paper_key, 'id:titled');
  h = harness({ csv:csv([noDoiRow]) }); await error(await h.request(null, {}, 'https://site.test/api/pdf?id=both'), 404, 'pdf_not_found');
  assert.equal(h.auditWrap.rows()[0].result_code, 'pdf_not_found');
  h = harness(); await error(await h.request(null, {}, 'https://site.test/api/pdf?id=invalid'), 404, 'pdf_not_found'); assert.equal(githubCalls(h).length, 0);
  h = harness(); await error(await h.request(null, {}, 'https://site.test/api/pdf?id=unknown'), 404, 'pdf_not_found'); assert.equal(githubCalls(h).length, 0);
  h = harness(); await error(await h.request(null, {}, 'https://site.test/api/pdf?id=article&id=titled'), 400, 'pdf_bad_id'); assert.equal(githubCalls(h).length, 0);
  for (const extra of ['repo=other/repo', 'path=secret.pdf', 'doi=10.1000/exact', 'passphrase=synthetic-test-passphrase']) {
    h = harness(); await error(await h.request(null, {}, 'https://site.test/api/pdf?id=article&' + extra), 400, 'pdf_bad_id'); assert.equal(githubCalls(h).length, 0);
    await error(await h.get({}, 'https://site.test/api/pdf?id=article&' + extra), 400, 'pdf_bad_id'); assert.equal(githubCalls(h).length, 0);
  }
  h = harness(); await error(await h.request(null, {}, 'https://site.test/api/pdf?id=__proto__'), 404, 'pdf_not_found'); assert.equal(githubCalls(h).length, 0);

  h = harness({ csv:csv([[...normalRow.slice(0, 1), '10.1000/exactly-different', ...normalRow.slice(2)]]) });
  await error(await h.request(null), 404, 'pdf_not_found'); assert.equal(githubCalls(h).length, 1);
  {
    const upper = row => [...row.slice(0, 6), row[6].toUpperCase()];
    const otherPdf = Buffer.from('%PDF-1.7\nAnother synthetic article\n%%EOF\n');
    const other = row => [...row.slice(0, 6), sha256(otherPdf)];
    for (const [id, rows] of [['article', [normalRow, normalRow]], ['article', [normalRow, upper(normalRow)]], ['titled', [noDoiRow, noDoiRow]], ['article', [normalRow, normalRow, normalRow]]]) {
      h = harness({ csv:csv(rows) }); const same = await h.request(null, {}, 'https://site.test/api/pdf?id=' + id);
      assert.equal(same.status, 200, 'duplicate rows with one SHA-256 download normally'); assert.deepEqual(Buffer.from(await same.arrayBuffer()), pdf); assert.equal(githubCalls(h).length, 3);
    }
    for (const [id, rows] of [['article', [normalRow, other(normalRow)]], ['titled', [noDoiRow, other(noDoiRow)]], ['article', [normalRow, normalRow, other(normalRow)]],
      ['article', [[...normalRow.slice(0, 6), 'invalid'], [...normalRow.slice(0, 6), 'invalid']]], ['article', [normalRow, [...normalRow.slice(0, 6), 'invalid']]]]) {
      h = harness({ csv:csv(rows) }); await error(await h.request(null, {}, 'https://site.test/api/pdf?id=' + id), 409, 'pdf_ambiguous'); assert.equal(githubCalls(h).length, 1);
      assert.equal(h.auditWrap.rows()[0].result_code, 'pdf_ambiguous');
    }
  }
  {
    const categoryCsv = rows => '\uFEFF' + [[...columns, '文件类别'], ...rows].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
    const file = (row, name, label) => [...row.slice(0, 5), '期刊/2026/' + name + '.pdf', sha256(Buffer.from('%PDF-1.7\n' + name + '\n%%EOF\n')), label];
    const main = row => [...row, '正文'];
    const supplement = (row, n = 1) => file(row, '补充' + n, '补充材料'), translation = row => file(row, '译本', '译本');
    const ok = async (id, rows, message, build = categoryCsv) => {
      h = harness({ csv:build(rows) }); const result = await h.request(null, {}, 'https://site.test/api/pdf?id=' + id);
      assert.equal(result.status, 200, message); assert.deepEqual(Buffer.from(await result.arrayBuffer()), pdf, message); assert.equal(githubCalls(h).length, 3, message);
    };
    const refused = async (id, rows, message, build = categoryCsv) => {
      h = harness({ csv:build(rows) }); await error(await h.request(null, {}, 'https://site.test/api/pdf?id=' + id), 409, 'pdf_ambiguous'); assert.equal(githubCalls(h).length, 1, message);
    };
    await ok('article', [supplement(normalRow), main(normalRow)], '1 main text + supplement');
    await ok('article', [translation(normalRow), main(normalRow)], '2 main text + translation');
    await ok('article', [supplement(normalRow, 1), main(normalRow), supplement(normalRow, 2)], '3 two supplements + main text');
    await refused('article', [file(normalRow, '未判定', ''), [...normalRow, '']], '4 all categories blank keeps the old ambiguity');
    await refused('article', [supplement(normalRow), translation(normalRow)], '5 categories but no main text');
    await refused('article', [main(normalRow), main(file(normalRow, '另一正文', '').slice(0, 7))], '6 two main texts with different SHA-256');
    await ok('article', [main(normalRow), main([...normalRow.slice(0, 6), normalRow[6].toUpperCase()])], '7 two main texts, one SHA-256');
    await refused('article', [[...normalRow, '补充材料']], '8 a single supplement is never sent as the article');
    await ok('article', [main(normalRow)], '9 a single main text');
    await ok('article', [file(normalRow, '未判定', ''), main(normalRow)], '10 main text + undecided blank row');
    await ok('article', [file(normalRow, '待定', '待定'), main(normalRow)], 'unknown category values are ignored');
    await ok('article', [supplement(normalRow), [...normalRow, ' 正文 ']], 'category cells are trimmed');
    await ok('titled', [supplement(noDoiRow), main(noDoiRow)], 'title matches follow the same category rule');
    await ok('article', [[...normalRow, '']], 'a single uncategorised row is unchanged');
    await ok('article', [normalRow], '11 old index, one row', csv);
    await ok('article', [normalRow, normalRow], '11 old index, one file twice', csv);
    await refused('article', [normalRow, file(normalRow, '其他', '').slice(0, 7)], '11 old index, two files', csv);
  }
  for (const invalidCsv of ['"unclosed', csv([normalRow]).replace('SHA256', 'DOI'), csv([[...normalRow, 'extra']])]) {
    h = harness({ csv:invalidCsv }); await error(await h.request(null), 502, 'pdf_index_invalid'); assert.equal(githubCalls(h).length, 1);
  }
  for (const unsafePath of ['../private.pdf', '/private.pdf', 'folder\\private.pdf', 'folder/../private.pdf', 'https://attacker.example/private.pdf', 'folder//private.pdf', 'folder/file.html']) {
    const row = [...normalRow]; row[5] = unsafePath;
    h = harness({ csv:csv([row]) }); await error(await h.request(null), 502, 'pdf_index_invalid'); assert.equal(githubCalls(h).length, 1);
  }
  for (const hash of ['', 'invalid-sha', 'a'.repeat(63)]) {
    const row = [...normalRow]; row[6] = hash;
    h = harness({ csv:csv([row]) }); await error(await h.request(null), 502, 'pdf_index_invalid'); assert.equal(githubCalls(h).length, 1);
  }
  for (const metadata of [
    { type:'dir', path:pdfPath, size:pdf.length, sha:blobSha(pdf) },
    { type:'file', path:'other.pdf', size:pdf.length, sha:blobSha(pdf) },
    { type:'file', path:pdfPath, size:pdf.length, sha:'invalid' },
    { type:'file', path:pdfPath, size:pdf.length, sha:blobSha(pdf), target:'secret.pdf' },
    { type:'file', path:pdfPath, size:pdf.length + 1, sha:blobSha(pdf) },
    { type:'file', path:pdfPath, size:pdf.length, sha:'c'.repeat(40) }
  ]) {
    h = harness({ metadata }); await error(await h.request(null), 502, 'pdf_integrity');
    assert.equal(h.auditWrap.rows()[0].result_code, 'pdf_integrity');
  }
  h = harness({ metadata:{ type:'file', path:pdfPath, size:20 * 1024 * 1024 + 1, sha:blobSha(pdf) } });
  await error(await h.request(null), 413, 'pdf_too_large'); assert.equal(githubCalls(h).length, 2);
  const html = Buffer.from('<html>private GitHub error</html>');
  h = harness({ pdf:html, metadata:{ type:'file', path:pdfPath, size:html.length, sha:blobSha(html) } }); await error(await h.request(null), 502, 'pdf_integrity');
  const different = Buffer.from(pdf); different[10] ^= 1;
  h = harness({ pdf:different, metadata:{ type:'file', path:pdfPath, size:different.length, sha:blobSha(different) } }); await error(await h.request(null), 502, 'pdf_integrity');
  h = harness({ pdfResponse:() => new Response('secret private path', { status:404 }) }); await error(await h.request(null), 404, 'pdf_not_found');
  h = harness({ indexResponse:() => new Response(null, { headers:{ 'content-length':String(4 * 1024 * 1024 + 1) } }) }); await error(await h.request(null), 413, 'pdf_too_large');
  h = harness({ indexResponse:() => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1)); controller.close(); } })) });
  await error(await h.request(null), 413, 'pdf_too_large');
  h = harness({ timeoutMs:10, indexResponse:(_target, init) => new Response(new ReadableStream({ start(controller) { init.signal.addEventListener('abort', () => controller.error(new Error('synthetic body timeout'))); } })) });
  await error(await h.request(null), 504, 'pdf_timeout');

  h = harness({ pdfResponse:() => new Response(null, { status:302, headers:{ location:'https://raw.githubusercontent.com/dodoxiaxia/AI-/' + commit + '/' + pdfPath.split('/').map(encodeURIComponent).join('/') + '?token=synthetic-signed-url' } }) });
  const redirected = await h.request(null); assert.equal(redirected.status, 200); assert.equal(h.calls.filter(call => call.url.hostname === 'raw.githubusercontent.com').length, 1);
  for (const location of ['https://attacker.example/private.pdf', 'https://raw.githubusercontent.com/dodoxiaxia/AI-/' + otherCommit + '/wrong.pdf', 'https://api.github.com/elsewhere']) {
    h = harness({ pdfResponse:() => new Response(null, { status:302, headers:{ location } }) });
    await error(await h.request(null), 502, 'pdf_upstream'); assert.equal(h.calls.length, 3);
  }
  h = harness({ pdfResponse:() => new Response(null, { status:302, headers:{ location:'https://raw.githubusercontent.com/dodoxiaxia/AI-/' + commit + '/' + pdfPath.split('/').map(encodeURIComponent).join('/') } }), rawResponse:() => new Response(null, { status:302, headers:{ location:'https://attacker.example' } }) });
  await error(await h.request(null), 502, 'pdf_upstream'); assert.equal(h.calls.length, 4);

  {
    const row = (title, sha = sha256(pdf)) => [title, '', 'fixture', '', '', pdfPath, sha];
    const otherSha = sha256(Buffer.from('another file'));
    const get = async (id, rows) => { const run = harness({ csv:csv(rows) }); return run.request(null, {}, 'https://site.test/api/pdf?id=' + id); };
    assert.equal((await get('columnPrefixed', [row('Column Test Article')])).status, 200, 'site title carries the column label, index title does not');
    assert.equal((await get('columnPlain', [row('AI IN MEDICINE Column Test Article')])).status, 200, 'index title carries the column label');
    assert.equal((await get('columnPrefixed', [row('AI IN MEDICINE Column Test Article')])).status, 200, 'both carry it');
    await error(await get('columnPrefixed', [row('Column Test Article'), row('AI IN MEDICINE Column Test Article', otherSha)]), 409, 'pdf_ambiguous');
    assert.equal((await get('columnPrefixed', [row('Column Test Article'), row('AI IN MEDICINE Column Test Article')])).status, 200, 'same file under both spellings is one file');
    await error(await get('columnPrefixed', [row('Column Test Article'), row('Column  test article', otherSha)]), 409, 'pdf_ambiguous');
    await error(await get('columnLowercase', [row('Column Test Article')]), 404, 'pdf_not_found');
    await error(await get('columnUnknown', [row('Column Test Article')]), 404, 'pdf_not_found');
    await error(await get('columnPrefixed', [row('Other Article')]), 404, 'pdf_not_found');
    await error(await get('columnDoi', [row('Whatever the title says')]), 404, 'pdf_not_found');
    assert.equal((await get('columnDoi', [normalRow])).status, 200, 'with a DOI only the DOI decides');
  }
  h = harness({ csv:csv([noDoiRow]) }); const fallback = await h.request(null, {}, undefined, { accept:'text/html' });
  assert.equal(fallback.status, 404); const page = await fallback.text(); assert(page.includes('https://doi.org/10.1000/exact')); assert(!page.includes(pdfPath)); assert(!page.includes(env.GITHUB_LIBRARY_TOKEN));
  const method = await h.context.worker.fetch(new Request('https://site.test/api/pdf?id=article', { method:'PUT' }), h.env); await error(method, 405, 'pdf_method');

  // Signed links are permanently deleted across /api/pdf, /api/fulltext, /api/acquire, and runtimeStatus omits pdfSignedLink.
  {
    const on = { PDF_SIGNED_LINK: 'true' };
    h = harness();
    for (const target of [
      () => h.request(valid, on, 'https://site.test/api/pdf?id=article&link=1'),
      () => h.get(on, 'https://site.test/api/pdf?id=article&t=1.x'),
      () => h.get(on, 'https://site.test/api/pdf?id=article&link=1'),
      () => h.request(valid, on, 'https://site.test/api/pdf?id=article&t=1.x'),
      () => h.request(valid, on, 'https://site.test/api/fulltext?doi=' + encodeURIComponent('10.1000/exact') + '&link=1'),
      () => h.get(on, 'https://site.test/api/fulltext?doi=' + encodeURIComponent('10.1000/exact') + '&t=1.x'),
      () => h.get(on, 'https://site.test/api/acquire?doi=' + encodeURIComponent('10.1000/exact') + '&t=1.x')
    ]) {
      await error(await target(), 404, 'pdf_link_disabled');
    }
    assert.equal(h.calls.length, 0);
    assert.equal(h.accessCalls.length, 0);
    assert.equal(h.auditWrap.rows().length, 0);
    const statusRes = await h.context.worker.fetch(new Request('https://site.test/api/ai?task=status'), { ...h.env, LLM_ENDPOINT: 'https://model.test/api', PDF_SIGNED_LINK: 'true' });
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert(!Object.hasOwn(statusBody, 'pdfSignedLink'), 'runtimeStatus must not expose pdfSignedLink');
  }

  console.log('PDF offline boundaries passed: Policy B Access + D1 audit, transitional rollback, permanent removal of signed links, no unauthorized GitHub access, commit pinning, exact DOI/title, CSV, paths, PDF/SHA/size/blob, safe redirects, downloads and HTML errors.');
})().catch(error => { console.error(error); process.exitCode = 1; });
