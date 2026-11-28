'use strict';
// Offline red-team & integration suite for Policy B PDF downloads:
// Cloudflare Access RS256 verification + permanent signed-link removal + D1 per-user audit ledger.
// Runs unconditionally on the pure-JS Node 20 compatible fake D1 adapter, and when node:sqlite
// is available, runs the exact same suite a second time against real SQLite.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('node:assert/strict');
const { webcrypto, createHash } = require('crypto');
const { createFakeD1 } = require('./fake_d1_sqlite.cjs');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  DatabaseSync = null;
}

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

function createRealSqliteAuditD1(ddlSql, opts = {}) {
  if (!DatabaseSync) throw new Error('node:sqlite not available');
  const db = new DatabaseSync(':memory:');
  db.exec(ddlSql);
  db.exec(ddlSql); // Idempotent schema check.
  const state = { queries: 0, throwPrepare: !!opts.throwPrepare, throwQuery: !!opts.throwQuery, failResult: !!opts.failResult, zeroChanges: !!opts.zeroChanges, emptyResult: !!opts.emptyResult, missingMeta: !!opts.missingMeta };
  const makeStmt = (sql, params = []) => ({
    bind(...bound) { return makeStmt(sql, bound); },
    async run() {
      state.queries++;
      if (state.throwQuery) throw new Error('synthetic audit D1 query failure');
      if (state.emptyResult) return {};
      if (state.missingMeta) return { success: true };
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

function createFakeAuditD1(ddlSql, opts = {}) {
  const fake = createFakeD1(ddlSql, opts);
  fake.db.exec(ddlSql); // Idempotent schema check.
  return {
    db: fake.db,
    state: fake.state,
    d1: fake.d1,
    rows() {
      return fake.db.prepare('SELECT id, ts_utc_ms, email_hash, paper_key, result_code, entry_type, ua_hash FROM pdf_download_audit ORDER BY id').all();
    }
  };
}

function createAuditD1(ddlSql, opts = {}) {
  const backend = opts.backend || 'fake';
  if (backend === 'sqlite') return createRealSqliteAuditD1(ddlSql, opts);
  return createFakeAuditD1(ddlSql, opts);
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
  const auditWrap = opts.noAuditDb ? null : createAuditD1(ddl, { backend: opts.backend || 'fake', ...(opts.d1Opts || {}) });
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

async function runBackend(backend) {
  const openHarness = (opts = {}) => createHarness({ ...opts, backend });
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

  // 1. Signed links permanently disabled (404 pdf_link_disabled) before Access / KV / secrets,
  //    writing rejection audit rows (and preserving 404 if rejection audit write fails).
  {
    const h = openHarness({ jwksKeys: [keyA.jwk] });
    h.seedFulltext();
    const jwt = await tokenFor(keyA, h.getNowSec());
    const linkPaths = [
      ['GET', '/api/pdf?id=policyb&t=123.abc', 'id:policyb'],
      ['GET', '/api/pdf?id=policyb&link=1', 'id:policyb'],
      ['POST', '/api/pdf?id=policyb&link=1', 'id:policyb'],
      ['POST', '/api/pdf?id=policyb&t=123.abc', 'id:policyb'],
      ['GET', '/api/fulltext?doi=' + encodeURIComponent(DOI) + '&t=123.abc', 'doi:' + DOI],
      ['GET', '/api/fulltext?doi=' + encodeURIComponent(DOI) + '&link=1', 'doi:' + DOI],
      ['POST', '/api/fulltext?doi=' + encodeURIComponent(DOI) + '&link=1', 'doi:' + DOI],
      ['GET', '/api/acquire?doi=' + encodeURIComponent(DOI) + '&t=123.abc', 'doi:' + DOI],
      ['POST', '/api/acquire?doi=' + encodeURIComponent(DOI) + '&link=1', 'doi:' + DOI],
      ['GET', '/api/pdf?link=1', 'unknown'],
      ['GET', '/api/fulltext?doi=bad-doi&t=1', 'unknown'],
      ['GET', '/api/acquire?t=1', 'unknown']
    ];
    for (const [method, urlPath] of linkPaths) {
      const res = await h.call(urlPath, {
        method,
        headers: { 'cf-access-jwt-assertion': jwt },
        ...(method === 'POST' ? { body: '' } : {})
      }, { PDF_SIGNED_LINK: 'true' });
      assert.equal(res.status, 404, `${method} ${urlPath} must return 404`);
      const text = await res.text();
      assert(!text.includes('%PDF-'), `${urlPath} error response must not contain PDF bytes`);
      assert.equal(JSON.parse(text).error, 'pdf_link_disabled');
    }
    assert.equal(h.stats.jwks, 0);
    assert.equal(h.stats.github, 0);
    assert.equal(h.stats.kvReads, 0);
    const linkRows = h.auditWrap.rows();
    assert.equal(linkRows.length, linkPaths.length);
    for (let i = 0; i < linkPaths.length; i++) {
      assert.equal(linkRows[i].email_hash, 'anon');
      assert.equal(linkRows[i].paper_key, linkPaths[i][2]);
      assert.equal(linkRows[i].result_code, 'pdf_link_disabled');
    }

    // Early invalid ID / DOI / method rejections across download endpoints write audit rows (paper_key='unknown' when invalid).
    const earlyRejects = [
      ['GET', '/api/pdf?id=bad!id', 400, 'pdf_bad_id', 'unknown', 'GET:/api/pdf', {}],
      ['GET', '/api/pdf', 400, 'pdf_bad_id', 'unknown', 'GET:/api/pdf', {}],
      ['DELETE', '/api/pdf?id=policyb', 405, 'pdf_method', 'id:policyb', 'DELETE:/api/pdf', {}],
      ['GET', '/api/fulltext?doi=not-a-doi', 400, 'library_bad_doi', 'unknown', 'GET:/api/fulltext', {}],
      ['GET', '/api/fulltext', 400, 'library_bad_doi', 'unknown', 'GET:/api/fulltext', {}],
      ['DELETE', '/api/fulltext?doi=' + encodeURIComponent(DOI), 405, 'library_method', 'doi:' + DOI, 'DELETE:/api/fulltext', {}],
      ['GET', '/api/acquire?doi=bad-doi', 400, 'library_bad_doi', 'unknown', 'GET:/api/acquire', {}],
      ['GET', '/api/muse/request?doi=bad-doi', 400, 'library_bad_doi', 'unknown', 'GET:/api/muse/request', { MUSE_FULLTEXT_ENABLED: 'true', MUSE_FULLTEXT_KEY: 'synthetic_muse_key_0123456789_abcdef' }]
    ];
    for (const [method, urlPath, expectedStatus, expectedCode, _pk, _et, envOverride] of earlyRejects) {
      const res = await h.call(urlPath, { method }, envOverride);
      assert.equal(res.status, expectedStatus, `${method} ${urlPath} status`);
      const text = await res.text();
      assert(!text.includes('%PDF-'), `${urlPath} error response must not contain PDF bytes`);
      assert.equal(JSON.parse(text).error, expectedCode);
    }
    const allEarlyRows = h.auditWrap.rows().slice(linkPaths.length);
    assert.equal(allEarlyRows.length, earlyRejects.length);
    for (let i = 0; i < earlyRejects.length; i++) {
      assert.equal(allEarlyRows[i].email_hash, 'anon');
      assert.equal(allEarlyRows[i].result_code, earlyRejects[i][3]);
      assert.equal(allEarlyRows[i].paper_key, earlyRejects[i][4]);
      assert.equal(allEarlyRows[i].entry_type, earlyRejects[i][5]);
    }

    const status = await (await h.call('/api/ai?task=status', {}, { PDF_SIGNED_LINK: 'true', LLM_ENDPOINT: 'https://model.fixture/api' })).json();
    assert.equal(Object.hasOwn(status, 'pdfSignedLink'), false);
  }

  // 2. Anonymous, spoofed headers, invalid JWT/JWKS, and missing Access config fail closed (403 login_required)
  //    AND write 'anon' audit rows when PDF_AUDIT_DB is configured, without touching GitHub or KV.
  {
    const h = openHarness({ jwksKeys: [keyA.jwk] });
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
      const hj = openHarness({ onJwks });
      const res = await hj.call('/api/pdf?id=policyb', { headers: { 'cf-access-jwt-assertion': await tokenFor(keyA, hj.getNowSec()) } });
      assert.equal(res.status, 403);
      assert.equal((await res.json()).error, 'login_required');
    }
  }

  // 3. Valid JWT whose email is NOT in ACCESS_ALLOWED_EMAILS -> 403 access_denied + salted email_hash in D1 (no plaintext email).
  {
    const h = openHarness({ jwksKeys: [keyA.jwk] });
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
  //    a) Auth OK + missing PDF_AUDIT_DB or AUDIT_HASH_SALT -> 503 audit_unavailable BEFORE GitHub/KV, zero PDF bytes.
  //    b) Auth OK + D1 write failure (incl. {} empty receipt, missing meta, missing success:true, zero changes, throw) on 'success' -> 503 audit_unavailable, ZERO PDF bytes!
  //    c) Rejection audit write failure (missing DB/salt or D1 write failure) does NOT alter original rejection result (400/403/404 preserved, zero PDF bytes).
  {
    const hNoDb = openHarness({ jwksKeys: [keyA.jwk], noAuditDb: true });
    hNoDb.seedFulltext();
    const jwt = await tokenFor(keyA, hNoDb.getNowSec());
    for (const urlPath of ['/api/pdf?id=policyb', '/api/fulltext?doi=' + encodeURIComponent(DOI), '/api/acquire?doi=' + encodeURIComponent(DOI) + '&download=1']) {
      const r = await hNoDb.call(urlPath, { headers: { 'cf-access-jwt-assertion': jwt } });
      assert.equal(r.status, 503);
      const text = await r.text();
      assert(!text.includes('%PDF-'));
      assert.equal(JSON.parse(text).error, 'audit_unavailable');
    }
    assert.equal(hNoDb.stats.github, 0);
    assert.equal(hNoDb.stats.kvReads, 0);

    // Rejection without audit DB preserves rejection result.
    assert.equal((await hNoDb.call('/api/pdf?id=policyb')).status, 403);
    assert.equal((await hNoDb.call('/api/pdf?id=policyb&link=1')).status, 404);
    assert.equal((await hNoDb.call('/api/fulltext?doi=invalid')).status, 400);

    // Missing/blank AUDIT_HASH_SALT: authorized download -> 503 audit_unavailable; rejections preserve original status.
    const hNoSalt = openHarness({ jwksKeys: [keyA.jwk], envOverrides: { AUDIT_HASH_SALT: '   ' } });
    hNoSalt.seedFulltext();
    const noSaltJwt = await tokenFor(keyA, hNoSalt.getNowSec());
    const rNoSalt = await hNoSalt.call('/api/pdf?id=policyb', { headers: { 'cf-access-jwt-assertion': noSaltJwt } });
    assert.equal(rNoSalt.status, 503);
    const noSaltBody = await rNoSalt.text();
    assert(!noSaltBody.includes('%PDF-'));
    assert.equal(JSON.parse(noSaltBody).error, 'audit_unavailable');
    assert.equal(hNoSalt.stats.github, 0);
    const rNoSaltFt = await hNoSalt.call('/api/fulltext?doi=' + encodeURIComponent(DOI), { headers: { 'cf-access-jwt-assertion': noSaltJwt } });
    assert.equal(rNoSaltFt.status, 503);
    const noSaltFtBody = await rNoSaltFt.text();
    assert(!noSaltFtBody.includes('%PDF-'));
    assert.equal(JSON.parse(noSaltFtBody).error, 'audit_unavailable');
    assert.equal((await hNoSalt.call('/api/pdf?id=policyb')).status, 403);
    assert.equal((await hNoSalt.call('/api/pdf?id=policyb&t=1.x')).status, 404);
    assert.equal((await hNoSalt.call('/api/pdf?id=bad!id')).status, 400);

    // D1 throws / fails / returns {} or missing meta on 'success' -> must NOT leak PDF bytes!
    for (const d1Opts of [
      { emptyResult: true },
      { missingMeta: true },
      { throwQuery: true },
      { failResult: true },
      { zeroChanges: true },
      { throwPrepare: true }
    ]) {
      const hFail = openHarness({ jwksKeys: [keyA.jwk], d1Opts });
      hFail.seedFulltext();
      const j = await tokenFor(keyA, hFail.getNowSec());
      for (const urlPath of ['/api/pdf?id=policyb', '/api/fulltext?doi=' + encodeURIComponent(DOI), '/api/acquire?doi=' + encodeURIComponent(DOI) + '&download=1']) {
        const method = urlPath.includes('download=1') ? 'POST' : 'GET';
        const r = await hFail.call(urlPath, { method, headers: { 'cf-access-jwt-assertion': j }, ...(method === 'POST' ? { body: '' } : {}) });
        assert.equal(r.status, 503, `${urlPath} must fail closed on D1 error (${JSON.stringify(d1Opts)})`);
        const text = await r.text();
        assert(!text.includes('%PDF-'), 'PDF bytes must never be returned when audit write fails');
        assert.equal(JSON.parse(text).error, 'audit_unavailable');
      }
      // Rejection audit write failure does NOT change rejection status/error!
      const rAnon = await hFail.call('/api/pdf?id=policyb');
      assert.equal(rAnon.status, 403);
      assert.equal((await rAnon.json()).error, 'login_required');
      const outsiderJwt = await tokenFor(keyA, hFail.getNowSec(), { email: 'stranger@example.com' });
      const rDenied = await hFail.call('/api/fulltext?doi=' + encodeURIComponent(DOI), { headers: { 'cf-access-jwt-assertion': outsiderJwt } });
      assert.equal(rDenied.status, 403);
      assert.equal((await rDenied.json()).error, 'access_denied');
      const rMiss = await hFail.call('/api/pdf?id=does-not-exist', { headers: { 'cf-access-jwt-assertion': j } });
      assert.equal(rMiss.status, 404);
      assert.equal((await rMiss.json()).error, 'pdf_not_found');
      const rLink = await hFail.call('/api/pdf?id=policyb&link=1');
      assert.equal(rLink.status, 404);
      assert.equal((await rLink.json()).error, 'pdf_link_disabled');
      const rBadDoi = await hFail.call('/api/fulltext?doi=invalid');
      assert.equal(rBadDoi.status, 400);
      assert.equal((await rBadDoi.json()).error, 'library_bad_doi');
    }

    // Custom D1 mock missing success:true (only meta.changes=1), missing meta.changes, or non-numeric changes (true, "1", [1]) must fail closed with 503 & zero PDF bytes!
    for (const receipt of [
      { meta: { changes: 1 } },
      { success: true, meta: {} },
      { success: true, meta: { changes: 2 } },
      { success: true, meta: { changes: true } },
      { success: true, meta: { changes: '1' } },
      { success: true, meta: { changes: [1] } },
      null
    ]) {
      const hCustom = openHarness({ jwksKeys: [keyA.jwk] });
      hCustom.seedFulltext();
      const j = await tokenFor(keyA, hCustom.getNowSec());
      const badDb = {
        prepare: () => ({
          bind() { return this; },
          async run() { return receipt; }
        })
      };
      const r = await hCustom.call('/api/fulltext?doi=' + encodeURIComponent(DOI), {
        headers: { 'cf-access-jwt-assertion': j }
      }, { PDF_AUDIT_DB: badDb });
      assert.equal(r.status, 503);
      const text = await r.text();
      assert(!text.includes('%PDF-'));
      assert.equal(JSON.parse(text).error, 'audit_unavailable');
    }
  }

  // 5. End-to-end authorized downloads & failure audits across /api/pdf, /api/fulltext, /api/acquire?download=1 (incl. Muse mode).
  {
    const h = openHarness({ jwksKeys: [keyA.jwk] });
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

  // 6. No passphrase rollback and full Policy B operation with PDF_DOWNLOAD_PASSPHRASE removed:
  //    - Even if PDF_PASSPHRASE_ROLLBACK='true' and PDF_DOWNLOAD_PASSPHRASE is set (with or without Access config),
  //      shared passphrase NEVER grants access or renders a password form.
  //    - Removing PDF_DOWNLOAD_PASSPHRASE leaves all allowlisted member download & acquire flows working (no 503 pdf_not_configured).
  {
    const h = openHarness({ jwksKeys: [keyA.jwk] });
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

    // Unconfigured Access (with or without rollback='true') -> fail closed (403 login_required), never shows passphrase form or returns PDF bytes.
    for (const extraEnv of [
      { ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '', ACCESS_ALLOWED_EMAILS: '' },
      { ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '', ACCESS_ALLOWED_EMAILS: '', PDF_PASSPHRASE_ROLLBACK: 'true', PDF_SIGNED_LINK: 'true' }
    ]) {
      const formPdf = await h.call('/api/pdf?id=policyb', { headers: { accept: 'text/html' } }, extraEnv);
      assert.equal(formPdf.status, 403);
      const formHtml = await formPdf.text();
      assert(!formHtml.includes('name="passphrase"') && !formHtml.includes('type="password"'));

      for (const pathItem of ['/api/pdf?id=policyb', '/api/fulltext?doi=' + encDoi]) {
        const dl = await h.call(pathItem, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: 'passphrase=synthetic-shared-passphrase'
        }, extraEnv);
        assert.equal(dl.status, 403);
        const bodyText = await dl.text();
        assert(!bodyText.includes('%PDF-'));
        assert.equal(JSON.parse(bodyText).error, 'login_required');
      }
    }

    // With PDF_DOWNLOAD_PASSPHRASE deleted, allowlisted member flows succeed (200, exact PDF bytes).
    const jwt = await tokenFor(keyA, h.getNowSec());
    const noSecretEnv = { PDF_DOWNLOAD_PASSPHRASE: undefined };
    for (const [method, urlPath] of [
      ['GET', '/api/pdf?id=policyb'],
      ['GET', '/api/fulltext?doi=' + encDoi],
      ['POST', '/api/acquire?doi=' + encDoi + '&download=1']
    ]) {
      const r = await h.call(urlPath, { method, headers: { 'cf-access-jwt-assertion': jwt } }, noSecretEnv);
      assert.equal(r.status, 200, `${method} ${urlPath} must succeed without PDF_DOWNLOAD_PASSPHRASE`);
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), PDF_BYTES);
    }
  }

  // 7. HTML error messages & available status pages (no password form on available result under Policy B).
  {
    const h = openHarness({ jwksKeys: [keyA.jwk] });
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

    const assertPublicAcquireHtmlSafe = (pubHtml, label, expectPublicNote = true) => {
      assert(!pubHtml.includes('/api/fulltext') && !pubHtml.includes('/api/pdf'), `${label} must not include /api/fulltext or /api/pdf`);
      assert(!pubHtml.includes('download=1'), `${label} must not expose download=1`);
      assert(!pubHtml.includes('获取、保存并下载 PDF'), `${label} must not expose download submit button`);
      assert(!pubHtml.includes('type="password"'), `${label} must not include password input`);
      for (const m of pubHtml.matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
        const target = m[1] ?? m[2] ?? m[3] ?? '';
        assert(!/\/api\/(?:fulltext|pdf)|download=1/i.test(target), `${label} <a href> must not target internal download: ${target}`);
      }
      for (const m of pubHtml.matchAll(/<form\b[^>]*\baction\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
        const target = m[1] ?? m[2] ?? m[3] ?? '';
        assert(!/\/api\/(?:fulltext|pdf)|download=1/i.test(target), `${label} <form action> must not target internal download: ${target}`);
      }
      assert(pubHtml.includes('https://doi.org/'), `${label} must retain official DOI link`);
      if (expectPublicNote) assert(pubHtml.includes('公开页仅提供出版社链接'), `${label} must explain public-link-only policy`);
    };

    // Anonymous GET /api/acquire?doi=... and /api/muse/request?doi=... across available, unseeded/pending/review, and manual_needed
    // in normal, async, and Muse modes MUST NOT expose internal download links or download=1 forms.
    const museEnv = { MUSE_FULLTEXT_ENABLED: 'true', MUSE_FULLTEXT_KEY: 'synthetic_muse_key_0123456789_abcdef' };
    h.seedFulltext();
    for (const [routePath, extraEnv, expectPublicNote] of [
      ['/api/acquire?doi=' + encodeURIComponent(DOI), {}, true],
      ['/api/acquire?doi=' + encodeURIComponent(DOI), { FULLTEXT_ASYNC_ENABLED: 'true' }, true],
      ['/api/acquire?doi=' + encodeURIComponent(DOI), museEnv, true],
      ['/api/muse/request?doi=' + encodeURIComponent(DOI), museEnv, true]
    ]) {
      const pubRes = await h.call(routePath, { headers: htmlAccept }, extraEnv);
      assert.equal(pubRes.status, 200);
      assertPublicAcquireHtmlSafe(await pubRes.text(), `available ${routePath}`, expectPublicNote);
    }

    // Unseeded, pending, review, and manual_needed anonymous GET /api/acquire in normal mode: no download=1 form or button.
    const unseededDoi = '10.1000/unseeded-public';
    const pendingDoi = '10.1000/pending-public';
    const reviewDoi = '10.1000/review-public';
    const manualDoi = '10.1000/manual-public';
    h.seedFulltext(pendingDoi, PDF_BYTES, 'pending');
    h.stores.set('library:attempt:' + pendingDoi, JSON.stringify({ status: 'pending', retryAfter: h.getNowSec() * 1000 + 60000 }));
    h.seedFulltext(reviewDoi, PDF_BYTES, 'review');
    h.seedFulltext(manualDoi, PDF_BYTES, 'manual_needed');
    for (const [checkDoi, expectedStatus, extraEnv] of [
      [unseededDoi, 200, {}],
      [pendingDoi, 200, {}],
      [reviewDoi, 200, {}],
      [manualDoi, 202, {}],
      [unseededDoi, 200, { FULLTEXT_ASYNC_ENABLED: 'true' }],
      [manualDoi, 200, { GROK_FULLTEXT_ENABLED: 'true', GROK_FULLTEXT_URL: 'https://grok.fixture/acquire', GROK_FULLTEXT_KEY: 'synthetic_grok_key_0123456789' }]
    ]) {
      const res = await h.call('/api/acquire?doi=' + encodeURIComponent(checkDoi), { headers: htmlAccept }, extraEnv);
      assert.equal(res.status, expectedStatus, `anon GET /api/acquire for ${checkDoi}`);
      const html = await res.text();
      assertPublicAcquireHtmlSafe(html, `anon GET /api/acquire (${checkDoi})`, false);
      assert(!/<form\b/i.test(html), `anon GET /api/acquire (${checkDoi}) must not render submit/download form`);
      assert(html.includes('https://doi.org/' + checkDoi));
    }

    // Authenticated allowlisted member GET /api/acquire?doi=... (normal mode) still receives the download=1 form.
    const memberFormRes = await h.call('/api/acquire?doi=' + encodeURIComponent(unseededDoi), {
      headers: { ...htmlAccept, 'cf-access-jwt-assertion': validJwt }
    });
    assert.equal(memberFormRes.status, 200);
    const memberFormHtml = await memberFormRes.text();
    assert(memberFormHtml.includes('action="/api/acquire?doi=' + encodeURIComponent(unseededDoi) + '&amp;download=1"'));
    assert(memberFormHtml.includes('获取、保存并下载 PDF'));
  }

  // 8. Four human-facing entries (/api/fulltext-source, /api/muse/reader-upload, /api/muse/retry, /api/acquire/retry):
  //    a) Anonymous GET -> 403 login_required; outsider GET -> 403 access_denied; no KV read, no form rendered, rejection audited.
  //    b) Anonymous POST & outsider POST -> 403 login_required / access_denied, zero PDF bytes, D1 rejection audit row written.
  //    c) Allowlisted member GET -> 200 form/status; POST -> succeeds normally.
  {
    const museKey = 'synthetic_muse_key_0123456789_abcdef';
    const museEnv = { MUSE_FULLTEXT_ENABLED: 'true', MUSE_FULLTEXT_KEY: museKey };
    const encDoi = encodeURIComponent(DOI);
    const outsiderEmail = 'outsider@example.com';
    const expectedOutsiderHash = sha256Hex(salt + '\0' + outsiderEmail).slice(0, 24);
    const htmlAccept = { accept: 'text/html' };

    const seedRecoverableMuse = h => {
      h.seedFulltext(DOI, PDF_BYTES, 'manual_needed');
      const nowMs = h.getNowSec() * 1000;
      const jobId = '0b3f6c1e-2a4d-4e8f-9c0b-1d2e3f4a5b6c';
      h.stores.set('library:muse-job:' + DOI, JSON.stringify({
        version: 1,
        id: jobId,
        doi: DOI,
        state: 'failed',
        reason: 'agent_failed',
        createdAt: nowMs - 3600000,
        updatedAt: nowMs - 60000,
        queueKey: 'library:muse-queue:' + String(nowMs - 3600000).padStart(13, '0') + ':' + jobId
      }));
    };

    const cases = [
      { route: '/api/fulltext-source', env: {}, expectForm: true },
      { route: '/api/muse/reader-upload', env: museEnv, expectForm: true },
      { route: '/api/muse/retry', env: museEnv, setup: seedRecoverableMuse, expectForm: true },
      { route: '/api/acquire/retry', env: {}, setup: h => h.seedFulltext(DOI, PDF_BYTES, 'manual_needed'), expectForm: true },
      { route: '/api/acquire/retry', env: museEnv, setup: seedRecoverableMuse, expectForm: false }
    ];

    for (const item of cases) {
      const h = openHarness({ jwksKeys: [keyA.jwk] });
      if (item.setup) item.setup(h);
      const urlPath = item.route + '?doi=' + encDoi;
      const memberJwt = await tokenFor(keyA, h.getNowSec());
      const outsiderJwt = await tokenFor(keyA, h.getNowSec(), { email: outsiderEmail });
      const kvReadsBefore = h.stats.kvReads;

      // a) Anonymous GET -> 403 login_required, no KV read, no form.
      const anonGetHtml = await h.call(urlPath, { method: 'GET', headers: htmlAccept }, item.env);
      assert.equal(anonGetHtml.status, 403, `anon GET ${item.route} HTML`);
      const anonGetHtmlText = await anonGetHtml.text();
      assert(!anonGetHtmlText.includes('<form') && !anonGetHtmlText.includes('%PDF-'));
      assert(anonGetHtmlText.includes('内部访问验证'));

      const anonGetJson = await h.call(urlPath, { method: 'GET' }, item.env);
      assert.equal(anonGetJson.status, 403, `anon GET ${item.route} JSON`);
      assert.equal((await anonGetJson.json()).error, 'login_required');

      // Outsider GET -> 403 access_denied, no KV read, no form.
      const outGet = await h.call(urlPath, { method: 'GET', headers: { ...htmlAccept, 'cf-access-jwt-assertion': outsiderJwt } }, item.env);
      assert.equal(outGet.status, 403, `outsider GET ${item.route}`);
      const outGetText = await outGet.text();
      assert(!outGetText.includes('<form') && !outGetText.includes('%PDF-'));
      assert(outGetText.includes('不在允许下载'));
      assert.equal(h.stats.kvReads, kvReadsBefore, `${item.route} unauthorized GET must not read KV`);

      // b) Anonymous & outsider POST -> 403 + D1 rejection audit row.
      const anonPost = await h.call(urlPath, { method: 'POST', body: '' }, item.env);
      assert.equal(anonPost.status, 403, `anon POST ${item.route}`);
      const anonPostText = await anonPost.text();
      assert(!anonPostText.includes('%PDF-'));
      assert.equal(JSON.parse(anonPostText).error, 'login_required');

      const outPost = await h.call(urlPath, { method: 'POST', headers: { 'cf-access-jwt-assertion': outsiderJwt }, body: '' }, item.env);
      assert.equal(outPost.status, 403, `outsider POST ${item.route}`);
      assert.equal((await outPost.json()).error, 'access_denied');

      const rows = h.auditWrap.rows();
      assert.equal(rows.length, 5, `${item.route} must write 5 rejection audit rows`);
      assert.deepEqual(rows.map(r => [r.entry_type, r.email_hash, r.paper_key, r.result_code]), [
        ['GET:' + item.route, 'anon', 'doi:' + DOI, 'login_required'],
        ['GET:' + item.route, 'anon', 'doi:' + DOI, 'login_required'],
        ['GET:' + item.route, expectedOutsiderHash, 'doi:' + DOI, 'access_denied'],
        ['POST:' + item.route, 'anon', 'doi:' + DOI, 'login_required'],
        ['POST:' + item.route, expectedOutsiderHash, 'doi:' + DOI, 'access_denied']
      ]);

      // c) Allowlisted member GET & POST succeed.
      const memberGet = await h.call(urlPath, { method: 'GET', headers: { ...htmlAccept, 'cf-access-jwt-assertion': memberJwt } }, item.env);
      assert([200, 202].includes(memberGet.status), `member GET ${item.route} status=${memberGet.status}`);
      const memberGetText = await memberGet.text();
      if (item.expectForm) {
        assert.equal(memberGet.status, 200);
        assert(memberGetText.includes('<form'), `member GET ${item.route} must render form`);
      } else {
        assert(memberGetText.includes('/api/muse/retry?doi='), `member GET ${item.route} (Muse) renders task status`);
      }

      let memberPost;
      if (item.route === '/api/muse/reader-upload') {
        const uploadPdf = Buffer.from('%PDF-1.7\nMember upload fixture\n' + 'x'.repeat(52000) + '\n%%EOF\n');
        const form = new FormData();
        form.append('pdf', new Blob([uploadPdf], { type: 'application/pdf' }), 'paper.pdf');
        memberPost = await h.call(urlPath, { method: 'POST', headers: { 'cf-access-jwt-assertion': memberJwt }, body: form }, item.env);
        assert.equal(memberPost.status, 202);
        assert.equal((await memberPost.json()).job.stage, 'verifying');
      } else {
        memberPost = await h.call(urlPath, { method: 'POST', headers: { 'cf-access-jwt-assertion': memberJwt }, body: '' }, item.env);
        assert([200, 202].includes(memberPost.status), `member POST ${item.route} status=${memberPost.status}`);
        const postBody = await memberPost.json();
        assert.equal(postBody.ok, true, `member POST ${item.route} ok`);
      }
    }
  }

  // 9. Access misconfiguration guard for /api/acquire and /api/muse/request:
  //    Leaving these paths outside Access causes member browser POSTs (carrying only CF_Authorization cookie,
  //    without cf-access-jwt-assertion header) to fail with 403 login_required; protecting them via Access so
  //    cf-access-jwt-assertion is injected allows member POSTs to succeed (even without PDF_DOWNLOAD_PASSPHRASE).
  {
    const museEnv = { MUSE_FULLTEXT_ENABLED: 'true', MUSE_FULLTEXT_KEY: 'synthetic_muse_key_0123456789_abcdef', PDF_DOWNLOAD_PASSPHRASE: undefined };
    const normalEnv = { PDF_DOWNLOAD_PASSPHRASE: undefined };
    const postDoi = encodeURIComponent(DOI);

    for (const [entryType, urlPath, expectedStatus, extraEnv] of [
      ['POST:/api/acquire', '/api/acquire?doi=' + postDoi, 200, normalEnv],
      ['POST:/api/acquire', '/api/acquire?doi=' + postDoi, 202, museEnv],
      ['POST:/api/muse/request', '/api/muse/request?doi=' + postDoi, 202, museEnv]
    ]) {
      const h = openHarness({ jwksKeys: [keyA.jwk] });
      const memberJwt = await tokenFor(keyA, h.getNowSec());

      const cookieOnlyRes = await h.call(urlPath, {
        method: 'POST',
        headers: { cookie: 'CF_Authorization=' + memberJwt + '; xz_maintainer=1' },
        body: ''
      }, extraEnv);
      assert.equal(cookieOnlyRes.status, 403, `cookie-only POST ${urlPath} must fail with 403 when outside Access`);
      assert.equal((await cookieOnlyRes.json()).error, 'login_required');
      assert.equal(h.stats.github, 0);
      assert.equal(h.stats.crossref, 0);
      const misconfigRows = h.auditWrap.rows();
      assert.equal(misconfigRows.length, 1);
      assert.deepEqual([misconfigRows[0].entry_type, misconfigRows[0].email_hash, misconfigRows[0].paper_key, misconfigRows[0].result_code], [
        entryType, 'anon', 'doi:' + DOI, 'login_required'
      ]);

      const accessRes = await h.call(urlPath, {
        method: 'POST',
        headers: { 'cf-access-jwt-assertion': memberJwt },
        body: ''
      }, extraEnv);
      assert.equal(accessRes.status, expectedStatus, `Access-injected POST ${urlPath} must succeed`);
      const body = await accessRes.json();
      assert.equal(body.ok, true);
    }
  }

  console.log(`PDF Policy B Access + D1 audit red-team suite (${backend}) passed: signed links dead, RS256/JWKS/allowlist/ID-probing/early-rejects audited, strict D1 success===true & meta.changes===1 enforced, rejection audit failures preserve status, no passphrase rollback.`);
}

async function runPolicyBAuditSuite() {
  const backends = ['fake'];
  if (DatabaseSync) backends.push('sqlite');
  for (const backend of backends) {
    await runBackend(backend);
  }
}

module.exports = {
  runPolicyBAuditSuite,
  runBackend,
  createAuditD1,
  hasNodeSqlite: () => !!DatabaseSync
};

if (require.main === module) {
  runPolicyBAuditSuite().catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}
