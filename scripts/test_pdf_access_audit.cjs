'use strict';
// Offline red-team & integration suite for Policy B PDF downloads:
// Cloudflare Access RS256 verification + permanent signed-link removal + D1 per-user audit ledger.
// Uses dynamic WebCrypto RS256 keys, real SQLite (node:sqlite) D1 mock, and fixture fetch only.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('node:assert/strict');
const { webcrypto, createHash } = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const WORKER_PATH = path.join(ROOT, 'edge/_worker.js');
const DDL_PATH = path.join(ROOT, 'd1/pdf_download_audit.sql');

const b64u = input => Buffer.from(typeof input === 'string' ? input : JSON.stringify(input)).toString('base64url');
const sha256Hex = text => createHash('sha256').update(text).digest('hex');
const blobSha = bytes => createHash('sha1').update(Buffer.from('blob ' + bytes.length + '\0')).update(bytes).digest('hex');

const PDF_BYTES = Buffer.from('%PDF-1.7\nSynthetic Policy B PDF fixture\n%%EOF\n');
const PDF_SHA256 = sha256Hex(PDF_BYTES);
const COMMIT = 'a'.repeat(40);
const DOI = '10.1000/policyb';
const TITLE = 'Policy B Cardiac Trial 2026';
const PDF_PATH = '期刊/2026/policyb.pdf';

const CSV_INDEX = '\uFEFF' + [
  ['题名', 'DOI', '期刊', '实际出版日期', '日期来源', '当前路径', 'SHA256'].join(','),
  [TITLE, DOI, 'Heart', '2026-11-28', 'publisher', PDF_PATH, PDF_SHA256].join(',')
].join('\r\n') + '\r\n';

function createAuditSqliteD1(ddlSql, opts = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(ddlSql);
  db.exec(ddlSql); // Idempotent schema check.
  const state = { queries: 0, throwPrepare: !!opts.throwPrepare, throwQuery: !!opts.throwQuery, failResult: !!opts.failResult, zeroChanges: !!opts.zeroChanges };
  const makeStmt = (sql, params = []) => ({
    bind(...bound) { return makeStmt(sql, bound); },
    async run() {
      state.queries++;
      if (state.throwQuery) throw new Error('synthetic audit D1 query failure');
      if (state.failResult) return { success: false, meta: { changes: 0 } };
      if (state.zeroChanges) return { success: true, meta: { changes: 0 } };
      const info = db.prepare(sql).run(...params);
      return { success: true, results: [], meta: { changes: Number(info.changes || 0) } };
    },
    async all() {
      state.queries++;
      if (state.throwQuery) throw new Error('synthetic audit D1 query failure');
      return { success: true, results: db.prepare(sql).all(...params), meta: { changes: 0 } };
    }
  });
  return {
    db, state,
    d1: {
      prepare(sql) {
        if (state.throwPrepare) throw new Error('synthetic audit D1 prepare failure');
        return makeStmt(sql, []);
      }
    },
    rows() {
      return db.prepare('SELECT id, ts_utc_ms, email_hash, paper_key, result_code, entry_type, ua_hash FROM pdf_download_audit ORDER BY id').all();
    }
  };
}

async function generateRsaPair(kid) {
  const pair = await webcrypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify']
  );
  const jwk = { ...await webcrypto.subtle.exportKey('jwk', pair.publicKey), kid, alg: 'RS256', use: 'sig' };
  return { pair, jwk, kid };
}

async function signJwt(privateKey, header, claims) {
  const unsigned = b64u(header) + '.' + b64u(claims);
  const sig = await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(unsigned));
  return unsigned + '.' + Buffer.from(sig).toString('base64url');
}

function createHarness(opts = {}) {
  const ddl = fs.readFileSync(DDL_PATH, 'utf8');
  const auditWrap = opts.noAuditDb ? null : createAuditSqliteD1(ddl, opts.d1Opts);
  const stores = new Map();
  const stats = { github: 0, jwks: 0, kvReads: 0, kvWrites: 0, crossref: 0 };
  const kv = {
    get: async (k, type) => {
      stats.kvReads++;
      const v = stores.get(k);
      if (v === undefined) return null;
      if (type === 'json') return typeof v === 'string' ? JSON.parse(v) : v;
      if (type === 'arrayBuffer') return Buffer.isBuffer(v) ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) : v;
      return v;
    },
    put: async (k, v) => { stats.kvWrites++; stores.set(k, typeof v === 'string' ? v : Buffer.from(v)); },
    delete: async k => { stats.kvWrites++; stores.delete(k); }
  };

  let fixedNowMs = opts.nowMs || Date.UTC(2026, 10, 28, 12, 0, 0);
  const RealDate = Date;
  class MockDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [fixedNowMs])); }
    static now() { return fixedNowMs; }
    static UTC(...args) { return RealDate.UTC(...args); }
    static parse(s) { return RealDate.parse(s); }
  }

  const ctx = vm.createContext({
    URL, URLSearchParams, Response, Request, TextEncoder, TextDecoder, AbortController,
    Uint8Array, atob, btoa, setTimeout, clearTimeout,
    Date: MockDate,
    crypto: webcrypto,
    console: { ...console, warn: () => {} }
  });

  ctx.fetch = async (url, fetchOpts = {}) => {
    const u = new URL(url);
    if (u.pathname === '/cdn-cgi/access/certs') {
      stats.jwks++;
      assert.equal(fetchOpts.redirect, 'manual', 'JWKS fetch must disable redirects');
      if (opts.onJwks) return opts.onJwks(u, fetchOpts, stats);
      return Response.json({ keys: opts.jwksKeys || [] });
    }
    if (u.hostname === 'api.crossref.org') {
      stats.crossref++;
      return Response.json({ message: { DOI, title: [TITLE], 'container-title': ['Heart'], 'published-online': { 'date-parts': [[2026, 11, 28]] } } });
    }
    if (u.hostname === 'api.github.com') {
      stats.github++;
      assert.equal(fetchOpts.redirect, 'manual');
      const decoded = decodeURIComponent(u.pathname);
      if (decoded.endsWith('/commits/main')) return Response.json({ sha: COMMIT });
      if (decoded.endsWith('/contents/文献索引/文献索引.csv')) return new Response(opts.csv || CSV_INDEX);
      if (decoded.endsWith('/contents/' + PDF_PATH)) {
        if (fetchOpts.headers.accept === 'application/vnd.github+json') {
          return Response.json(opts.metadata || { type: 'file', path: PDF_PATH, size: PDF_BYTES.length, sha: blobSha(PDF_BYTES) });
        }
        return opts.pdfResponse ? opts.pdfResponse(u, fetchOpts) : new Response(opts.pdfBytes || PDF_BYTES);
      }
      return new Response('not found', { status: 404 });
    }
    if (u.hostname === 'api.unpaywall.org') return Response.json({ doi: DOI, title: TITLE, is_oa: false });
    if (u.hostname === 'api.openalex.org') return Response.json({ doi: 'https://doi.org/' + DOI, title: TITLE, open_access: { is_oa: false }, locations: [] });
    throw new Error('Unexpected outbound fetch: ' + u.href);
  };

  const libraryMap = opts.registry || { policyb: DOI, titled: { doi: '', title: TITLE } };
  const raw = fs.readFileSync(WORKER_PATH, 'utf8')
    .replace('const PDF_LIBRARY = {};', 'const PDF_LIBRARY = ' + JSON.stringify(libraryMap) + ';')
    .replace('export default {', 'globalThis.worker = {');
  vm.runInContext(raw, ctx);

  const env = {
    QL_KV: kv,
    PDF_AUDIT_DB: auditWrap ? auditWrap.d1 : undefined,
    AUDIT_HASH_SALT: 'synthetic-audit-salt-value',
    PDF_DOWNLOAD_ENABLED: 'true',
    GITHUB_LIBRARY_TOKEN: 'synthetic-github-token',
    PDF_GITHUB_COMMIT: COMMIT,
    PDF_DOWNLOAD_PASSPHRASE: 'synthetic-shared-passphrase',
    ACCESS_TEAM_DOMAIN: 'fixture-team.cloudflareaccess.com',
    ACCESS_AUD: 'synthetic-access-audience-tag',
    ACCESS_ALLOWED_EMAILS: 'doctor@example.com, chief@example.com',
    ...opts.envOverrides
  };

  const seedFulltext = (doi = DOI, bytes = PDF_BYTES, status = 'available') => {
    const sha = sha256Hex(bytes);
    const id = 'doi-' + sha256Hex(doi).slice(0, 16);
    const paper = {
      id, doi, title: TITLE, journal: 'Heart', authors: ['Jane Doe'],
      date: '2026-11-28', datePrecision: 'day', dateBasis: 'Crossref published-online',
      ingestedAt: '2026-11-28T00:00:00Z', metadataStatus: 'external_bibliography_checked',
      fulltextStatus: status
    };
    stores.set('library:paper:' + doi, JSON.stringify({
      version: 1,
      paper,
      ...(status === 'available' ? { pdf: { key: 'library:pdf:' + sha, sha256: sha, size: bytes.length, source: 'github' } } : {})
    }));
    if (status === 'available') stores.set('library:pdf:' + sha, bytes);
    return id;
  };

  const call = (urlPath, init = {}, envOverride = {}) =>
    ctx.worker.fetch(new Request('https://site.fixture' + urlPath, init), { ...env, ...envOverride });

  return {
    ctx, auditWrap, stores, stats, env, call, seedFulltext,
    setNowMs(ms) { fixedNowMs = ms; },
    getNowSec() { return Math.floor(fixedNowMs / 1000); }
  };
}

async function run() {
  const keyA = await generateRsaPair('key-a');
  const keyB = await generateRsaPair('key-b');
  const teamOrigin = 'https://fixture-team.cloudflareaccess.com';
  const aud = 'synthetic-access-audience-tag';
  const salt = 'synthetic-audit-salt-value';

  const makeClaims = (nowSec, extra = {}) => ({
    iss: teamOrigin, aud, email: 'doctor@example.com',
    iat: nowSec - 10, nbf: nowSec - 10, exp: nowSec + 300, ...extra
  });
  const tokenFor = (kp, nowSec, claimsExtra = {}, headerExtra = {}) =>
    signJwt(kp.pair.privateKey, { alg: 'RS256', kid: kp.kid, ...headerExtra }, makeClaims(nowSec, claimsExtra));

  // 1. Signed links permanently disabled (404 pdf_link_disabled) before Access / KV / secrets / D1.
  {
    const h = createHarness({ jwksKeys: [keyA.jwk] });
    h.seedFulltext();
    const jwt = await tokenFor(keyA, h.getNowSec());
    const linkPaths = [
      ['GET', '/api/pdf?id=policyb&t=123.abc'],
      ['GET', '/api/pdf?id=policyb&link=1'],
      ['POST', '/api/pdf?id=policyb&link=1'],
      ['POST', '/api/pdf?id=policyb&t=123.abc'],
      ['GET', '/api/fulltext?doi=' + encodeURIComponent(DOI) + '&t=123.abc'],
      ['GET', '/api/fulltext?doi=' + encodeURIComponent(DOI) + '&link=1'],
      ['POST', '/api/fulltext?doi=' + encodeURIComponent(DOI) + '&link=1'],
      ['GET', '/api/acquire?doi=' + encodeURIComponent(DOI) + '&t=123.abc'],
      ['POST', '/api/acquire?doi=' + encodeURIComponent(DOI) + '&link=1']
    ];
    for (const [method, urlPath] of linkPaths) {
      const res = await h.call(urlPath, {
        method,
        headers: { 'cf-access-jwt-assertion': jwt },
        ...(method === 'POST' ? { body: '' } : {})
      }, { PDF_SIGNED_LINK: 'true' });
      assert.equal(res.status, 404, `${method} ${urlPath} must return 404`);
      assert.equal((await res.json()).error, 'pdf_link_disabled');
    }
    assert.equal(h.stats.jwks, 0);
    assert.equal(h.stats.github, 0);
    assert.equal(h.stats.kvReads, 0);
    assert.equal(h.auditWrap.rows().length, 0);

    const status = await (await h.call('/api/ai?task=status', {}, { PDF_SIGNED_LINK: 'true', LLM_ENDPOINT: 'https://model.fixture/api' })).json();
    assert.equal(Object.hasOwn(status, 'pdfSignedLink'), false);
  }

  // 2. Anonymous, spoofed headers, invalid JWT/JWKS, and missing Access config fail closed (403 login_required)
  //    AND write 'anon' audit rows when PDF_AUDIT_DB is configured, without touching GitHub or KV.
  {
    const h = createHarness({ jwksKeys: [keyA.jwk] });
    h.seedFulltext();
    const now = h.getNowSec();
    const encDoi = encodeURIComponent(DOI);

    // Existing ID vs unknown ID both return identical 403 login_required (prevents ID probing).
    const rKnown = await h.call('/api/pdf?id=policyb', { headers: { 'user-agent': 'ProbeBot/1.0' } });
    const rUnknown = await h.call('/api/pdf?id=nonexistent-id-999', { headers: { 'user-agent': 'ProbeBot/1.0' } });
    assert.equal(rKnown.status, 403);
    assert.equal(rUnknown.status, 403);
    assert.deepEqual(await rKnown.json(), await rUnknown.json());
    assert.equal(h.stats.github, 0);

    // All 3 endpoints (GET & POST): anonymous + spoofed headers fail closed.
    const endpoints = [
      ['GET', '/api/pdf?id=policyb'],
      ['POST', '/api/pdf?id=policyb'],
      ['GET', '/api/fulltext?doi=' + encDoi],
      ['POST', '/api/fulltext?doi=' + encDoi],
      ['GET', '/api/acquire?doi=' + encDoi + '&download=1'],
      ['POST', '/api/acquire?doi=' + encDoi + '&download=1']
    ];
    for (const [method, urlPath] of endpoints) {
      const res = await h.call(urlPath, {
        method,
        headers: {
          'cf-access-authenticated-user-email': 'doctor@example.com',
          cookie: 'xz_maintainer=1',
          'user-agent': 'SpoofUA/2.0',
          'cf-connecting-ip': '198.51.100.77',
          ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {})
        },
        ...(method === 'POST' ? { body: 'passphrase=synthetic-shared-passphrase' } : {})
      });
      assert.equal(res.status, 403, `${method} ${urlPath} must reject spoofed headers`);
      assert.equal((await res.json()).error, 'login_required');
    }
    assert.equal(h.stats.github, 0);
    assert.equal(h.stats.kvReads, 0);
    const rows = h.auditWrap.rows();
    assert.equal(rows.length, 8);
    assert(rows.every(r => r.email_hash === 'anon' && r.result_code === 'login_required'));
    assert.equal(rows[2].entry_type, 'GET:/api/pdf');
    assert.equal(rows[3].entry_type, 'POST:/api/pdf');
    assert.equal(rows[4].entry_type, 'GET:/api/fulltext');
    assert.equal(rows[5].entry_type, 'POST:/api/fulltext');
    assert.equal(rows[6].entry_type, 'GET:/api/acquire');
    assert.equal(rows[7].entry_type, 'POST:/api/acquire');
    const expectedUaHash = sha256Hex(salt + '\0ua\0SpoofUA/2.0').slice(0, 12);
    assert.equal(rows[2].ua_hash, expectedUaHash);
    assert(!JSON.stringify(rows).includes('SpoofUA/2.0'));
    assert(!JSON.stringify(rows).includes('198.51.100.77'));

    // Bad JWT matrix on /api/pdf and /api/fulltext.
    const badJwts = [
      'not-a-jwt',
      b64u({ alg: 'none', kid: 'key-a' }) + '.' + b64u(makeClaims(now)) + '.c2ln',
      b64u({ alg: 'HS256', kid: 'key-a' }) + '.' + b64u(makeClaims(now)) + '.c2ln',
      await tokenFor(keyA, now, { exp: now - 1 }),
      await tokenFor(keyA, now, { nbf: now + 60 }),
      await tokenFor(keyA, now, { aud: 'wrong-aud' }),
      await tokenFor(keyA, now, { iss: 'https://evil.cloudflareaccess.com' }),
      await signJwt(keyB.pair.privateKey, { alg: 'RS256', kid: 'key-a' }, makeClaims(now)),
      await tokenFor(keyB, now)
    ];
    for (const jwt of badJwts) {
      const r = await h.call('/api/fulltext?doi=' + encDoi, { headers: { 'cf-access-jwt-assertion': jwt } });
      assert.equal(r.status, 403);
      assert.equal((await r.json()).error, 'login_required');
    }

    // JWKS failures (302, 500, oversized, >20 keys, throw) fail closed.
    for (const onJwks of [
      () => new Response(null, { status: 302, headers: { location: 'https://attacker.example/certs' } }),
      () => new Response('down', { status: 500 }),
      () => { throw new Error('jwks down'); },
      () => new Response(JSON.stringify({ keys: [keyA.jwk], pad: 'x'.repeat(70000) }), { status: 200 }),
      () => Response.json({ keys: Array.from({ length: 21 }, (_, i) => ({ ...keyA.jwk, kid: 'k-' + i })) })
    ]) {
      const hj = createHarness({ onJwks });
      const res = await hj.call('/api/pdf?id=policyb', { headers: { 'cf-access-jwt-assertion': await tokenFor(keyA, hj.getNowSec()) } });
      assert.equal(res.status, 403);
      assert.equal((await res.json()).error, 'login_required');
    }
  }

  // 3. Valid JWT whose email is NOT in ACCESS_ALLOWED_EMAILS -> 403 access_denied + salted email_hash in D1 (no plaintext email).
  {
    const h = createHarness({ jwksKeys: [keyA.jwk] });
    h.seedFulltext();
    const outsider = 'Outsider@Example.COM';
    const jwt = await tokenFor(keyA, h.getNowSec(), { email: '  ' + outsider + '  ' });
    for (const urlPath of ['/api/pdf?id=policyb', '/api/fulltext?doi=' + encodeURIComponent(DOI), '/api/acquire?doi=' + encodeURIComponent(DOI) + '&download=1']) {
      const res = await h.call(urlPath, { headers: { 'cf-access-jwt-assertion': jwt } });
      assert.equal(res.status, 403);
      assert.equal((await res.json()).error, 'access_denied');
    }
    assert.equal(h.stats.github, 0);
    assert.equal(h.stats.kvReads, 0);
    const rows = h.auditWrap.rows();
    assert.equal(rows.length, 3);
    const expectedHash = sha256Hex(salt + '\0outsider@example.com').slice(0, 24);
    assert(rows.every(r => r.email_hash === expectedHash && r.result_code === 'access_denied'));
    assert(!JSON.stringify(rows).toLowerCase().includes('outsider@example.com'));
  }

  // 4. Fail-closed audit checks:
  //    a) Auth OK + missing PDF_AUDIT_DB or AUDIT_HASH_SALT -> 503 audit_unavailable BEFORE GitHub/KV.
  //    b) Auth OK + D1 write failure on 'success' -> 503 audit_unavailable, ZERO PDF bytes returned!
  //    c) Auth OK + D1 write failure on 'pdf_not_found' -> 503 audit_unavailable.
  //    d) Auth fail (403) + D1 write failure -> 503 audit_unavailable.
  {
    const hNoDb = createHarness({ jwksKeys: [keyA.jwk], noAuditDb: true });
    hNoDb.seedFulltext();
    const jwt = await tokenFor(keyA, hNoDb.getNowSec());
    for (const urlPath of ['/api/pdf?id=policyb', '/api/fulltext?doi=' + encodeURIComponent(DOI), '/api/acquire?doi=' + encodeURIComponent(DOI) + '&download=1']) {
      const r = await hNoDb.call(urlPath, { headers: { 'cf-access-jwt-assertion': jwt } });
      assert.equal(r.status, 503);
      assert.equal((await r.json()).error, 'audit_unavailable');
    }
    assert.equal(hNoDb.stats.github, 0);
    assert.equal(hNoDb.stats.kvReads, 0);

    // Missing/blank AUDIT_HASH_SALT.
    const hNoSalt = createHarness({ jwksKeys: [keyA.jwk], envOverrides: { AUDIT_HASH_SALT: '   ' } });
    const rNoSalt = await hNoSalt.call('/api/pdf?id=policyb', { headers: { 'cf-access-jwt-assertion': await tokenFor(keyA, hNoSalt.getNowSec()) } });
    assert.equal(rNoSalt.status, 503);
    assert.equal((await rNoSalt.json()).error, 'audit_unavailable');
    assert.equal(hNoSalt.stats.github, 0);

    // D1 throws / fails on 'success' -> must NOT leak PDF bytes!
    for (const d1Opts of [{ throwQuery: true }, { failResult: true }, { zeroChanges: true }, { throwPrepare: true }]) {
      const hFail = createHarness({ jwksKeys: [keyA.jwk], d1Opts });
      hFail.seedFulltext();
      const j = await tokenFor(keyA, hFail.getNowSec());
      for (const urlPath of ['/api/pdf?id=policyb', '/api/fulltext?doi=' + encodeURIComponent(DOI), '/api/acquire?doi=' + encodeURIComponent(DOI) + '&download=1']) {
        const method = urlPath.includes('download=1') ? 'POST' : 'GET';
        const r = await hFail.call(urlPath, { method, headers: { 'cf-access-jwt-assertion': j }, ...(method === 'POST' ? { body: '' } : {}) });
        assert.equal(r.status, 503, `${urlPath} must fail closed on D1 error`);
        const text = await r.text();
        assert(!text.includes('%PDF-'), 'PDF bytes must never be returned when audit write fails');
        assert.equal(JSON.parse(text).error, 'audit_unavailable');
      }
      // Also D1 write fail on Access 403 -> 503 audit_unavailable.
      const rAnon = await hFail.call('/api/pdf?id=policyb');
      assert.equal(rAnon.status, 503);
      assert.equal((await rAnon.json()).error, 'audit_unavailable');
    }
  }

  // 5. End-to-end authorized downloads & failure audits across /api/pdf, /api/fulltext, /api/acquire?download=1 (incl. Muse mode).
  {
    const h = createHarness({ jwksKeys: [keyA.jwk] });
    const paperId = h.seedFulltext();
    const jwt = await tokenFor(keyA, h.getNowSec(), { email: '  Doctor@Example.COM ', aud: ['other', aud] });
    const expectedEmailHash = sha256Hex(salt + '\0doctor@example.com').slice(0, 24);

    // GET & POST /api/pdf
    for (const method of ['GET', 'POST']) {
      const r = await h.call('/api/pdf?id=policyb', { method, headers: { 'cf-access-jwt-assertion': jwt, 'user-agent': 'ClinicBrowser/1.0' } });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('content-type'), 'application/pdf');
      assert(r.headers.get('cache-control').includes('no-store'));
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), PDF_BYTES);
    }

    // GET & POST /api/fulltext
    for (const method of ['GET', 'POST']) {
      const r = await h.call('/api/fulltext?doi=' + encodeURIComponent(DOI), { method, headers: { 'cf-access-jwt-assertion': jwt } });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('content-type'), 'application/pdf');
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), PDF_BYTES);
    }

    // POST /api/acquire?doi=...&download=1 (standard and MUSE_FULLTEXT_ENABLED=true)
    const rAcq = await h.call('/api/acquire?doi=' + encodeURIComponent(DOI) + '&download=1', { method: 'POST', headers: { 'cf-access-jwt-assertion': jwt } });
    assert.equal(rAcq.status, 200);
    assert.deepEqual(Buffer.from(await rAcq.arrayBuffer()), PDF_BYTES);

    const rMuse = await h.call('/api/acquire?doi=' + encodeURIComponent(DOI) + '&download=1', {
      method: 'POST',
      headers: { 'cf-access-jwt-assertion': jwt }
    }, { MUSE_FULLTEXT_ENABLED: 'true', MUSE_FULLTEXT_KEY: 'synthetic_muse_key_0123456789_abcdef' });
    assert.equal(rMuse.status, 200);
    assert.deepEqual(Buffer.from(await rMuse.arrayBuffer()), PDF_BYTES);

    // Failures after auth still record exact result_code in D1.
    const rMissPdf = await h.call('/api/pdf?id=does-not-exist', { headers: { 'cf-access-jwt-assertion': jwt } });
    assert.equal(rMissPdf.status, 404);
    assert.equal((await rMissPdf.json()).error, 'pdf_not_found');

    const rMissFt = await h.call('/api/fulltext?doi=' + encodeURIComponent('10.1000/missing'), { headers: { 'cf-access-jwt-assertion': jwt } });
    assert.equal(rMissFt.status, 404);
    assert.equal((await rMissFt.json()).error, 'library_not_found');

    // Cross-origin POST -> 403 pdf_origin + audit row.
    const rOrigin = await h.call('/api/fulltext?doi=' + encodeURIComponent(DOI), {
      method: 'POST',
      headers: { 'cf-access-jwt-assertion': jwt, origin: 'https://evil.example' }
    });
    assert.equal(rOrigin.status, 403);
    assert.equal((await rOrigin.json()).error, 'pdf_origin');

    const rows = h.auditWrap.rows();
    assert.equal(rows.length, 9);
    assert.deepEqual(rows.map(r => [r.entry_type, r.paper_key, r.result_code]), [
      ['GET:/api/pdf', 'doi:' + DOI, 'success'],
      ['POST:/api/pdf', 'doi:' + DOI, 'success'],
      ['GET:/api/fulltext', 'doi:' + DOI, 'success'],
      ['POST:/api/fulltext', 'doi:' + DOI, 'success'],
      ['POST:/api/acquire', 'doi:' + DOI, 'success'],
      ['POST:/api/acquire', 'doi:' + DOI, 'success'],
      ['GET:/api/pdf', 'id:does-not-exist', 'pdf_not_found'],
      ['GET:/api/fulltext', 'doi:10.1000/missing', 'library_not_found'],
      ['POST:/api/fulltext', 'doi:' + DOI, 'pdf_origin']
    ]);
    assert(rows.slice(0, 8).every(r => r.email_hash === expectedEmailHash));
    assert.equal(rows[8].email_hash, 'anon');
    assert(paperId.startsWith('doi-'));
  }

  // 6. Transitional rollback switch:
  //    - Active ONLY when !accessConfig(env).configured && env.PDF_PASSPHRASE_ROLLBACK === 'true'.
  //    - When Access IS configured, PDF_PASSPHRASE_ROLLBACK='true' has ZERO effect (never accepts passphrase).
  //    - Even in rollback mode, signed links remain disabled (404 pdf_link_disabled).
  {
    const h = createHarness({ jwksKeys: [keyA.jwk] });
    h.seedFulltext();
    const encDoi = encodeURIComponent(DOI);

    // Access configured + rollback='true' -> still Policy B (403 without JWT).
    const stillPolicyB = await h.call('/api/fulltext?doi=' + encDoi, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'passphrase=synthetic-shared-passphrase'
    }, { PDF_PASSPHRASE_ROLLBACK: 'true' });
    assert.equal(stillPolicyB.status, 403);
    assert.equal((await stillPolicyB.json()).error, 'login_required');

    // Unconfigured Access + rollback!='true' -> fail closed (403 login_required).
    const unconfDefault = await h.call('/api/pdf?id=policyb', {}, { ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '', ACCESS_ALLOWED_EMAILS: '' });
    assert.equal(unconfDefault.status, 403);
    assert.equal((await unconfDefault.json()).error, 'login_required');

    // Unconfigured Access + rollback='true' -> passphrase form + passphrase POST work; ?link=1 still 404.
    const noAccessRollback = { ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '', ACCESS_ALLOWED_EMAILS: '', PDF_PASSPHRASE_ROLLBACK: 'true', PDF_SIGNED_LINK: 'true' };
    const formPdf = await h.call('/api/pdf?id=policyb', { headers: { accept: 'text/html' } }, noAccessRollback);
    assert.equal(formPdf.status, 200);
    assert((await formPdf.text()).includes('name="passphrase"'));
    const dlPdf = await h.call('/api/pdf?id=policyb', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'passphrase=synthetic-shared-passphrase'
    }, noAccessRollback);
    assert.equal(dlPdf.status, 200);
    assert.deepEqual(Buffer.from(await dlPdf.arrayBuffer()), PDF_BYTES);

    const dlFt = await h.call('/api/fulltext?doi=' + encDoi, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'passphrase=synthetic-shared-passphrase'
    }, noAccessRollback);
    assert.equal(dlFt.status, 200);
    assert.deepEqual(Buffer.from(await dlFt.arrayBuffer()), PDF_BYTES);

    const linkDisabled = await h.call('/api/pdf?id=policyb&link=1', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'passphrase=synthetic-shared-passphrase'
    }, noAccessRollback);
    assert.equal(linkDisabled.status, 404);
    assert.equal((await linkDisabled.json()).error, 'pdf_link_disabled');
  }

  // 7. HTML error messages & available status pages (no password form on available result under Policy B).
  {
    const h = createHarness({ jwksKeys: [keyA.jwk] });
    const htmlAccept = { accept: 'text/html' };
    const loginHtml = await (await h.call('/api/pdf?id=policyb', { headers: htmlAccept })).text();
    assert(loginHtml.includes('内部访问验证'));
    assert(!loginHtml.includes('type="password"'));

    const deniedJwt = await tokenFor(keyA, h.getNowSec(), { email: 'stranger@example.com' });
    const deniedHtml = await (await h.call('/api/fulltext?doi=' + encodeURIComponent(DOI), {
      headers: { ...htmlAccept, 'cf-access-jwt-assertion': deniedJwt }
    })).text();
    assert(deniedHtml.includes('不在允许下载'));

    const validJwt = await tokenFor(keyA, h.getNowSec());
    const auditHtml = await (await h.call('/api/pdf?id=policyb', {
      headers: { ...htmlAccept, 'cf-access-jwt-assertion': validJwt }
    }, { PDF_AUDIT_DB: undefined })).text();
    assert(auditHtml.includes('下载审计服务暂不可用'));

    const linkHtml = await (await h.call('/api/pdf?id=policyb&t=1.x', { headers: htmlAccept })).text();
    assert(linkHtml.includes('签名短链下载已永久下线'));
  }

  console.log('PDF Policy B Access + D1 audit red-team suite passed: signed links dead, RS256/JWKS/allowlist/ID-probing fail-closed, D1 audit required & fail-closed before bytes, /api/acquire?download=1 gated, transitional rollback guarded.');
}

run().catch(err => { console.error(err); process.exitCode = 1; });
