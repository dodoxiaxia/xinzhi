'use strict';
// Offline red-team & integration suite for Cloudflare Access RS256 auth + D1 AI budget ledger.
// Runs unconditionally on the pure-JS Node 20 compatible fake D1 adapter, and when node:sqlite
// is available, runs the exact same suite a second time against real SQLite with atomic batch transactions.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { webcrypto } = require('crypto');
const { createFakeD1 } = require('./fake_d1_sqlite.cjs');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  DatabaseSync = null;
}

const ROOT = path.resolve(__dirname, '..');
const WORKER_PATH = path.join(ROOT, 'edge/_worker.js');
const DDL_PATH = path.join(ROOT, 'd1/ai_budget.sql');

const b64u = input => Buffer.from(typeof input === 'string' ? input : JSON.stringify(input)).toString('base64url');

function createRealSqliteD1(ddlSql, opts = {}) {
  if (!DatabaseSync) throw new Error('node:sqlite not available');
  const db = new DatabaseSync(':memory:');
  db.exec(ddlSql);
  const state = {
    queries: 0,
    batches: 0,
    rollbacks: 0,
    throwPrepare: typeof opts.throwPrepare === 'function' ? opts.throwPrepare : !!opts.throwPrepare,
    throwQuery: typeof opts.throwQuery === 'function' ? opts.throwQuery : !!opts.throwQuery,
    failResult: typeof opts.failResult === 'function' ? opts.failResult : !!opts.failResult,
    failBatchUnknown: typeof opts.failBatchUnknown === 'function' ? opts.failBatchUnknown : !!opts.failBatchUnknown
  };
  const shouldFlag = (flag, sql, params, phase) =>
    typeof flag === 'function' ? !!flag(sql, params, phase) : !!flag;
  let txQueue = Promise.resolve();
  const serialize = fn => {
    const run = txQueue.then(fn, fn);
    txQueue = run.catch(() => {});
    return run;
  };
  const makeStmt = (sql, params = []) => {
    const execAll = () => {
      state.queries++;
      if (shouldFlag(state.throwQuery, sql, params, 'all')) throw new Error('synthetic D1 query failure');
      if (shouldFlag(state.failResult, sql, params, 'all')) return { success: false, results: [] };
      const rows = db.prepare(sql).all(...params);
      return { success: true, results: rows, meta: { changes: 0 } };
    };
    const execRun = () => {
      state.queries++;
      if (shouldFlag(state.throwQuery, sql, params, 'run')) throw new Error('synthetic D1 write failure');
      if (shouldFlag(state.failResult, sql, params, 'run')) return { success: false, meta: { changes: 0 } };
      const info = db.prepare(sql).run(...params);
      return { success: true, results: [], meta: { changes: Number(info.changes || 0) } };
    };
    return {
      _sql: sql,
      _params: params,
      bind(...bound) { return makeStmt(sql, bound); },
      async all() { return serialize(() => execAll()); },
      async run() { return serialize(() => execRun()); },
      async first() {
        const res = await serialize(() => execAll());
        return res.results[0] || null;
      }
    };
  };
  const d1 = {
    prepare(sql) {
      if (shouldFlag(state.throwPrepare, sql, [], 'prepare')) throw new Error('synthetic D1 prepare failure');
      return makeStmt(sql, []);
    },
    async batch(stmts) {
      return serialize(() => {
        state.batches++;
        if (shouldFlag(state.throwQuery, 'BATCH', stmts, 'batch')) throw new Error('synthetic D1 batch failure');
        db.exec('BEGIN IMMEDIATE');
        const out = [];
        try {
          for (const stmt of stmts) {
            const upper = stmt._sql.trim().toUpperCase();
            if (upper.startsWith('SELECT')) {
              state.queries++;
              if (shouldFlag(state.throwQuery, stmt._sql, stmt._params, 'all')) throw new Error('synthetic D1 query failure');
              if (shouldFlag(state.failResult, stmt._sql, stmt._params, 'all')) {
                db.exec('ROLLBACK');
                state.rollbacks++;
                return stmts.map(() => ({ success: false, results: [], meta: { changes: 0 } }));
              }
              const rows = db.prepare(stmt._sql).all(...stmt._params);
              out.push({ success: true, results: rows, meta: { changes: 0 } });
            } else {
              state.queries++;
              if (shouldFlag(state.throwQuery, stmt._sql, stmt._params, 'run')) throw new Error('synthetic D1 write failure');
              if (shouldFlag(state.failResult, stmt._sql, stmt._params, 'run')) {
                db.exec('ROLLBACK');
                state.rollbacks++;
                return stmts.map(() => ({ success: false, results: [], meta: { changes: 0 } }));
              }
              const info = db.prepare(stmt._sql).run(...stmt._params);
              out.push({ success: true, results: [], meta: { changes: Number(info.changes || 0) } });
            }
          }
          db.exec('COMMIT');
          if (shouldFlag(state.failBatchUnknown, 'BATCH_COMMIT', stmts, 'after_commit')) {
            throw new Error('synthetic D1 settlement outcome unknown');
          }
          return out;
        } catch (err) {
          if (!err || err.message !== 'synthetic D1 settlement outcome unknown') {
            try { db.exec('ROLLBACK'); } catch {}
            state.rollbacks++;
          }
          throw err;
        }
      });
    }
  };
  const rows = () => db.prepare('SELECT window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at FROM ai_budget_ledger ORDER BY window_key').all();
  const row = key => db.prepare('SELECT * FROM ai_budget_ledger WHERE window_key = ?').get(key) || null;
  const reservations = () => db.prepare('SELECT * FROM ai_budget_reservations ORDER BY created_at, reservation_id').all();
  const reservation = id => db.prepare('SELECT * FROM ai_budget_reservations WHERE reservation_id = ?').get(id) || null;
  return { db, d1, state, rows, row, reservations, reservation };
}

function createD1Adapter(ddlSql, opts = {}) {
  const backend = opts.backend || 'fake';
  if (backend === 'sqlite') return createRealSqliteD1(ddlSql, opts);
  return createFakeD1(ddlSql, opts);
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

const ABSTRACT = 'This randomized clinical study enrolled 598 patients with vulnerable coronary plaques. ' +
  'The primary outcome was target-vessel failure at 2 years. Preventive intervention reduced events compared with medical therapy (5.5% versus 8.2%, P=0.039). ' +
  'No safety excess was observed during follow-up. Results require confirmation in broader cohorts. ';

const RECORDS = {
  '111': { pmid: '111', doi: '10.1234/alpha', title: 'Alpha preventive trial 2026', journalTitle: 'Fixture Heart', abstractText: ABSTRACT },
  '222': { pmid: '222', doi: '10.1234/beta', title: 'Beta cohort study 2026', journalTitle: 'Fixture Heart', abstractText: ABSTRACT.replace('598', '888') }
};

function makeModelPayload(userContent, usage) {
  let content;
  if (userContent.includes('"evidence"')) {
    const arts = JSON.parse(userContent);
    content = JSON.stringify({
      papers: arts.map(a => ({
        id: a.id,
        question: { text: '评估预防性干预效果', quote_id: a.evidence[0].id },
        population: { text: '纳入患者队列', quote_id: a.evidence[0].id },
        design: { text: '随机临床研究', quote_id: a.evidence[0].id },
        comparator: { text: '与药物治疗比较', quote_id: a.evidence[2].id },
        endpoints: { text: '2年主要终点', quote_id: a.evidence[1].id },
        results: { text: '事件率5.5%对8.2%，P=0.039', quote_id: a.evidence[2].id }
      }))
    });
  } else if (userContent.includes('"abstract"') && userContent.includes('"journal"')) {
    let parsed;
    try { parsed = JSON.parse(userContent); } catch { parsed = null; }
    if (Array.isArray(parsed)) {
      content = JSON.stringify({
        theme: '预防性干预与队列比较',
        papers: parsed.map(a => ({ id: a.id, point: '报告主要心血管结局与5.5%事件率' })),
        compare: '两项研究均关注2年随访结局。',
        questions: ['长期随访如何变化？', '人群特征是否一致？', '机制如何解释？'],
        caveat: '仅依据公开摘要。'
      });
    } else if (parsed && parsed.abstract && userContent.includes('title')) {
      // Distinguish quicklook vs translate by inspecting system prompt via caller, handled below.
      content = '';
    }
  }
  return { choices: [{ finish_reason: 'stop', message: { content } }], ...(usage !== undefined ? { usage } : {}) };
}

function createHarness(opts = {}) {
  const ddl = fs.readFileSync(DDL_PATH, 'utf8');
  const d1Wrap = opts.noD1 ? null : createD1Adapter(ddl, { backend: opts.backend || 'fake', ...(opts.d1Opts || {}) });
  const stores = new Map();
  const kv = {
    get: async (k, type) => { const v = stores.get(k); return type === 'json' && v ? JSON.parse(v) : (v || null); },
    put: async (k, v) => { stores.set(k, v); },
    delete: async k => { stores.delete(k); }
  };
  const stats = { metadata: 0, model: 0, jwks: 0, kvWrites: 0 };
  const trackedKv = {
    get: kv.get,
    put: async (k, v) => { stats.kvWrites++; return kv.put(k, v); },
    delete: async k => { stats.kvWrites++; return kv.delete(k); }
  };

  let fixedNowMs = opts.nowMs || Date.UTC(2026, 10, 15, 12, 0, 0);
  const RealDate = Date;
  class MockDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(fixedNowMs);
      else super(...args);
    }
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
    const u = String(url);
    if (u.endsWith('/cdn-cgi/access/certs')) {
      stats.jwks++;
      assert.equal(fetchOpts.redirect, 'manual', 'JWKS fetch must disable redirects');
      if (opts.onJwks) return opts.onJwks(u, fetchOpts, stats);
      return Response.json({ keys: opts.jwksKeys || [] });
    }
    if (u === 'https://model.fixture/api') {
      stats.model++;
      assert.equal(fetchOpts.redirect, 'manual', 'Model fetch must disable redirects');
      if (opts.onModel) return opts.onModel(u, fetchOpts, stats);
      const body = JSON.parse(fetchOpts.body);
      const sys = body.messages[0].content || '';
      const usr = body.messages[1].content || '';
      let payload;
      if (sys.includes('研究拆解') || usr.includes('"evidence"')) {
        payload = makeModelPayload(usr, opts.usage);
      } else if (sys.includes('综述') || sys.includes('讨论提纲')) {
        payload = makeModelPayload(usr, opts.usage);
      } else if (sys.includes('one_line')) {
        const sentenceA = 'This randomized clinical study enrolled 598 patients with vulnerable coronary plaques.';
        const sentenceB = 'Preventive intervention reduced events compared with medical therapy (5.5% versus 8.2%, P=0.039).';
        payload = { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
          title_zh: 'Alpha预防性试验',
          one_line: '预防性干预降低2年心血管事件。',
          design: '随机临床研究',
          limits: '需更大队列验证。',
          why_read: '提供斑块干预定量结果。',
          findings: [
            { text: '纳入598例患者。', quote: sentenceA },
            { text: '事件率5.5%对8.2%，P=0.039。', quote: sentenceB }
          ]
        }) } }] };
      } else if (sys.includes('标题忠实译为中文')) {
        payload = { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title_zh: 'Alpha预防性试验2026' }) } }] };
      } else if (sys.includes('专业译者') || sys.includes('title_zh')) {
        payload = { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
          title_zh: 'Alpha预防性试验2026',
          abstract_zh: '这项随机临床研究纳入598例冠状动脉易损斑块患者，评估2年靶血管失败主要终点。与药物治疗相比，预防性干预减少了事件发生（5.5%对8.2%，P=0.039）。随访期间未观察到安全性过量事件，相关结果仍需在更广泛的人群队列中进一步验证。'
        }) } }] };
      }
      if (opts.usage !== undefined) payload.usage = opts.usage;
      return Response.json(payload);
    }
    stats.metadata++;
    if (u.includes('europepmc')) {
      const q = new URL(u).searchParams.get('query') || '';
      const pmid = /EXT_ID:(\d+)/.exec(q)?.[1];
      const doi = /DOI:"([^"]+)"/.exec(q)?.[1];
      const rec = pmid ? RECORDS[pmid] : Object.values(RECORDS).find(r => r.doi === doi);
      return Response.json({ resultList: { result: rec ? [rec] : [] } });
    }
    return new Response('', { status: 404 });
  };

  const source = fs.readFileSync(WORKER_PATH, 'utf8').replace('export default {', 'globalThis.worker = {');
  vm.runInContext(source, ctx);

  const env = {
    QL_KV: trackedKv,
    AI_BUDGET_DB: d1Wrap ? d1Wrap.d1 : undefined,
    LLM_ENDPOINT: 'https://model.fixture/api',
    LLM_MODEL: 'glm-5.3-fixture',
    LLM_API_KEY: 'synthetic-llm-api-key',
    AI_MODEL_INPUT_CENTS_PER_M: '30',
    AI_MODEL_OUTPUT_CENTS_PER_M: '120',
    ACCESS_TEAM_DOMAIN: 'fixture-team.cloudflareaccess.com',
    ACCESS_AUD: 'synthetic-access-audience-tag',
    ACCESS_ALLOWED_EMAILS: 'reader@example.com, admin@example.com',
    ...opts.envOverrides
  };

  const call = async (urlPath, init = {}, envOverride = {}) => {
    const res = await ctx.worker.fetch(new Request('https://site.fixture' + urlPath, init), { ...env, ...envOverride });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };

  return {
    ctx, d1Wrap, stores, stats, env, call,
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
  const makeClaims = (nowSec, extra = {}) => ({
    iss: teamOrigin,
    aud,
    email: 'reader@example.com',
    iat: nowSec - 10,
    nbf: nowSec - 10,
    exp: nowSec + 300,
    ...extra
  });
  const tokenFor = async (kp, nowSec, claimsExtra = {}, headerExtra = {}) =>
    signJwt(kp.pair.privateKey, { alg: 'RS256', kid: kp.kid, ...headerExtra }, makeClaims(nowSec, claimsExtra));

  // 1. All 6 POST paths: anonymous cache miss -> 403 login_required; zero metadata/model/KV/D1 activity.
  const allSixPosts = [
    ['/api/ql', { pmid: '111' }],
    ['/api/ai', { task: 'translate', pmid: '111' }],
    ['/api/ai', { task: 'title', pmid: '111' }],
    ['/api/ai', { task: 'brief', mode: 'digest', items: [{ pmid: '111' }, { pmid: '222' }] }],
    ['/api/ai', { task: 'study', pmid: '111' }],
    ['/api/ai', { task: 'compare', items: [{ pmid: '111' }, { pmid: '222' }] }]
  ];
  {
    const h = openHarness({ jwksKeys: [keyA.jwk] });
    for (const [urlPath, payload] of allSixPosts) {
      const r = await h.call(urlPath, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.1' },
        body: JSON.stringify(payload)
      });
      assert.equal(r.status, 403, `Anonymous POST miss ${urlPath} ${payload.task || 'ql'} must be 403`);
      assert.equal(r.body.error, 'login_required');
    }
    assert.equal(h.stats.metadata, 0);
    assert.equal(h.stats.model, 0);
    assert.equal(h.stats.kvWrites, 0);
    assert.equal(h.d1Wrap.rows().length, 0);
  }

  // 2. Spoofed headers, maintainer cookie, and ?maintainer=1 cannot bypass Access JWT.
  {
    const h = openHarness({ jwksKeys: [keyA.jwk] });
    const unallowedJwt = await tokenFor(keyA, h.getNowSec(), { email: 'intruder@example.com' });
    const spoofCases = [
      ['/api/ql', { 'cf-access-authenticated-user-email': 'reader@example.com' }, { pmid: '111' }],
      ['/api/ai', { 'cf-access-authenticated-user-email': 'reader@example.com' }, { task: 'study', pmid: '111' }],
      ['/api/ql', { cookie: 'xz_maintainer=1' }, { pmid: '111' }],
      ['/api/ql?maintainer=1', {}, { pmid: '111' }],
      ['/api/ai?maintainer=1', { cookie: 'xz_maintainer=1', 'cf-access-authenticated-user-email': 'reader@example.com' }, { task: 'translate', pmid: '111' }],
      ['/api/ai', { 'cf-access-authenticated-user-email': 'reader@example.com', 'cf-access-jwt-assertion': unallowedJwt }, { task: 'brief', mode: 'huddle', items: [{ pmid: '111' }, { pmid: '222' }] }]
    ];
    for (let i = 0; i < spoofCases.length; i++) {
      const [urlPath, extraHeaders, body] = spoofCases[i];
      const r = await h.call(urlPath, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...extraHeaders },
        body: JSON.stringify(body)
      });
      assert.equal(r.status, 403, `Spoof case #${i} must be 403`);
      assert(['login_required', 'access_denied'].includes(r.body.error));
      if (extraHeaders['cf-access-jwt-assertion']) assert.equal(r.body.error, 'access_denied');
    }
    assert.equal(h.stats.metadata + h.stats.model + h.stats.kvWrites, 0);
    assert.equal(h.d1Wrap.rows().length, 0);
  }

  // 3. Fail-closed Access JWT / JWKS / config matrix.
  {
    const h = openHarness({ jwksKeys: [keyA.jwk] });
    const now = h.getNowSec();
    const validJwt = await tokenFor(keyA, now);
    const missingEnvCases = [
      { ACCESS_TEAM_DOMAIN: '' },
      { ACCESS_TEAM_DOMAIN: 'http://fixture-team.cloudflareaccess.com' },
      { ACCESS_TEAM_DOMAIN: 'localhost' },
      { ACCESS_TEAM_DOMAIN: 'fixture.invalid' },
      { ACCESS_TEAM_DOMAIN: 'fixture-team.cloudflareaccess.com:8443' },
      { ACCESS_TEAM_DOMAIN: 'fixture-team.cloudflareaccess.com/extra' },
      { ACCESS_AUD: '' },
      { ACCESS_ALLOWED_EMAILS: '' },
      { ACCESS_ALLOWED_EMAILS: '   ,  ; ' }
    ];
    for (const override of missingEnvCases) {
      const r = await h.call('/api/ql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': validJwt },
        body: JSON.stringify({ pmid: '111' })
      }, override);
      assert.equal(r.status, 403);
      assert.equal(r.body.error, 'login_required');
    }

    const badJwtCases = [
      ['malformed-1', 'not-a-jwt', 'login_required'],
      ['malformed-2', 'a.b', 'login_required'],
      ['malformed-4', 'a.b.c.d', 'login_required'],
      ['alg-none', b64u({ alg: 'none', kid: 'key-a' }) + '.' + b64u(makeClaims(now)) + '.c2ln', 'login_required'],
      ['alg-hs256', b64u({ alg: 'HS256', kid: 'key-a' }) + '.' + b64u(makeClaims(now)) + '.c2ln', 'login_required'],
      ['expired', await tokenFor(keyA, now, { exp: now - 1 }), 'login_required'],
      ['exp-now', await tokenFor(keyA, now, { exp: now }), 'login_required'],
      ['future-nbf', await tokenFor(keyA, now, { nbf: now + 60 }), 'login_required'],
      ['wrong-aud', await tokenFor(keyA, now, { aud: 'other-aud' }), 'login_required'],
      ['wrong-aud-arr', await tokenFor(keyA, now, { aud: ['a', 'b'] }), 'login_required'],
      ['wrong-iss', await tokenFor(keyA, now, { iss: 'https://other.cloudflareaccess.com' }), 'login_required'],
      ['bad-sig', await signJwt(keyB.pair.privateKey, { alg: 'RS256', kid: 'key-a' }, makeClaims(now)), 'login_required'],
      ['unknown-kid', await tokenFor(keyB, now), 'login_required'],
      ['not-allowlisted', await tokenFor(keyA, now, { email: 'stranger@example.com' }), 'access_denied']
    ];
    for (const [label, jwt, expectedError] of badJwtCases) {
      const r = await h.call('/api/ai', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwt },
        body: JSON.stringify({ task: 'translate', pmid: '111' })
      });
      assert.equal(r.status, 403, `${label} must fail closed with 403`);
      assert.equal(r.body.error, expectedError, `${label} expected ${expectedError}, got ${r.body.error}`);
    }

    // JWKS 3xx redirect, 500 error, network failure, oversized body, >20 keys -> all 403 fail-closed.
    for (const onJwks of [
      () => new Response(null, { status: 302, headers: { location: 'https://attacker.example/certs' } }),
      () => new Response('down', { status: 500 }),
      () => { throw new Error('synthetic jwks network down'); },
      () => new Response(JSON.stringify({ keys: [keyA.jwk], pad: 'x'.repeat(70000) }), { status: 200 }),
      () => Response.json({ keys: Array.from({ length: 21 }, (_, i) => ({ ...keyA.jwk, kid: 'k-' + i })) })
    ]) {
      const hj = openHarness({ onJwks });
      const r = await hj.call('/api/ql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': await tokenFor(keyA, hj.getNowSec()) },
        body: JSON.stringify({ pmid: '111' })
      });
      assert.equal(r.status, 403);
      assert.equal(r.body.error, 'login_required');
      assert.equal(hj.stats.model, 0);
    }
  }

  // 4. Valid JWT (including uppercase email & aud array) succeeds across all 6 POST paths, settles D1,
  //    AND anonymous GET/POST cache hits (including compare cache-assembly) still return 200 with compatible contracts!
  {
    const h = openHarness({ jwksKeys: [keyA.jwk], usage: { prompt_tokens: 1000, completion_tokens: 500 } });
    const jwt = await tokenFor(keyA, h.getNowSec(), { email: '  Reader@Example.COM ', aud: ['other', aud] });

    // Anonymous status check before generation: centralizes per-request canGenerate = false.
    const anonStatus = await h.call('/api/ai?task=status');
    assert.equal(anonStatus.status, 200);
    assert.equal(anonStatus.body.authRequired, true);
    assert.equal(anonStatus.body.accessConfigured, true);
    assert.equal(anonStatus.body.budgetConfigured, true);
    assert.equal(anonStatus.body.authenticated, false);
    assert.equal(anonStatus.body.budgetExhausted, false);
    assert.equal(anonStatus.body.canGenerate, false);
    const statusText = JSON.stringify(anonStatus.body);
    for (const secret of ['reader@example.com', 'admin@example.com', aud, 'fixture-team', 'synthetic-llm-api-key', 'spent_cents', 'cap_cents']) {
      assert(!statusText.includes(secret), 'status must never leak ' + secret);
    }

    // Authenticated status check.
    const authStatus = await h.call('/api/ai?task=status', { headers: { 'cf-access-jwt-assertion': jwt } });
    assert.equal(authStatus.status, 200);
    assert.equal(authStatus.body.authenticated, true);
    assert.equal(authStatus.body.canGenerate, true);

    // Anonymous GET miss -> 200, service-level canGenerate matches origin/main (true when service enabled).
    const anonGetMiss = await h.call('/api/ql?k=pmid:111');
    assert.equal(anonGetMiss.status, 200);
    assert.equal(anonGetMiss.body.found, false);
    assert.equal(anonGetMiss.body.canGenerate, true);

    // Run all 6 POST paths authenticated (note: do study 111 & 222 first, then test compare cache-assembly separately).
    const authedCalls = [
      ['/api/ql', { pmid: '111' }, 'ql'],
      ['/api/ai', { task: 'translate', pmid: '111' }, 'tr'],
      ['/api/ai', { task: 'title', pmid: '111' }, 'tt'],
      ['/api/ai', { task: 'brief', mode: 'digest', items: [{ pmid: '111' }, { pmid: '222' }] }, 'brief'],
      ['/api/ai', { task: 'study', pmid: '111' }, 'study'],
      ['/api/ai', { task: 'compare', items: [{ pmid: '111' }, { pmid: '222' }] }, 'compare']
    ];
    for (const [urlPath, payload, field] of authedCalls) {
      const r = await h.call(urlPath, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwt },
        body: JSON.stringify(payload)
      });
      assert.equal(r.status, 200, `Authed POST ${urlPath} ${payload.task || 'ql'} failed: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.ok, true);
      assert(r.body[field], `Missing ${field} in response`);
    }
    // JWKS should have been cached after first request.
    assert.equal(h.stats.jwks, 1, 'JWKS should be cached within TTL');

    // Verify D1 ledger rows and persistent reservations settled with zero lingering reserved_cents.
    const dayRow = h.d1Wrap.row('day:2026-11-15');
    const monthRow = h.d1Wrap.row('month:2026-11');
    assert(dayRow && monthRow);
    assert.equal(dayRow.reserved_cents, 0);
    assert.equal(monthRow.reserved_cents, 0);
    assert(dayRow.spent_cents >= 6 && monthRow.spent_cents === dayRow.spent_cents);
    const resRows = h.d1Wrap.reservations();
    assert(resRows.length >= 6 && resRows.every(r => r.status === 'settled' && r.actual_cents <= r.reserved_cents));

    // Now anonymous GET & anonymous POST cache hits MUST return 200 without auth or D1 spend,
    // and GET response shapes must match origin/main (brief omits canGenerate; others report service-level canGenerate(env)).
    const modelBefore = h.stats.model;
    const spentBefore = dayRow.spent_cents;
    const anonGetPaths = [
      ['/api/ql?k=pmid:111', 'ql', true],
      ['/api/ai?task=translate&k=pmid:111', 'tr', true],
      ['/api/ai?task=title&k=pmid:111', 'tt', true],
      ['/api/ai?task=brief&mode=digest&keys=' + encodeURIComponent(JSON.stringify(['pmid:111', 'pmid:222'])), 'brief', false],
      ['/api/ai?task=study&k=pmid:111', 'study', true],
      ['/api/ai?task=compare&keys=' + encodeURIComponent(JSON.stringify(['pmid:111', 'pmid:222'])), 'compare', true]
    ];
    for (const [p, field, expectCanGenerate] of anonGetPaths) {
      const r = await h.call(p);
      assert.equal(r.status, 200, `Anonymous GET hit ${p} must be 200`);
      assert.equal(r.body.found, true);
      assert(r.body[field], `Anonymous GET hit ${p} missing ${field}`);
      if (expectCanGenerate) assert.equal(r.body.canGenerate, true, `GET ${p} service canGenerate`);
      else assert.equal('canGenerate' in r.body, false, `GET ${p} must not add canGenerate`);

      const rOff = await h.call(p, {}, { AI_ENABLED: 'off' });
      assert.equal(rOff.status, 200);
      assert.equal(rOff.body.found, true);
      if (expectCanGenerate) assert.equal(rOff.body.canGenerate, false);
      else assert.equal('canGenerate' in rOff.body, false);
    }
    for (const [urlPath, payload, field] of authedCalls) {
      const r = await h.call(urlPath, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      assert.equal(r.status, 200, `Anonymous POST cache hit ${urlPath} ${payload.task || 'ql'} must be 200`);
      assert.equal(r.body.cached, true);
      assert(r.body[field], `Anonymous POST hit ${urlPath} missing ${field}`);
    }
    // Anonymous POST compare cache-assembly (when compare key is deleted, only study:111 & study:222 exist).
    const compareKey = await h.ctx.studyCacheKey('compare', ['pmid:111', 'pmid:222']);
    h.stores.delete(compareKey);
    const anonCompareAssembly = await h.call('/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'compare', items: [{ pmid: '111' }, { pmid: '222' }] })
    });
    assert.equal(anonCompareAssembly.status, 200);
    assert.equal(anonCompareAssembly.body.cached, true);
    assert.equal(anonCompareAssembly.body.compare.generatedBy, 'cache-assembly');
    assert.equal(anonCompareAssembly.body.canGenerate, true);
    assert.equal(h.stats.model, modelBefore);
    assert.equal(h.d1Wrap.row('day:2026-11-15').spent_cents, spentBefore);
  }

  // 5. D1 Concurrency race:
  //    a) N concurrent requests when remaining budget allows only 2.
  //    b) Last-unit race when BOTH day (199/200) and month (2999/3000) have room for only 1 request:
  //       in-flight reserved_cents + spent_cents never exceeds caps!
  {
    let releaseModel;
    const gateModel = new Promise(resolve => { releaseModel = resolve; });
    let inFlight = 0;
    const h = openHarness({
      jwksKeys: [keyA.jwk],
      envOverrides: { AI_BUDGET_DAILY_CENTS: '2', AI_BUDGET_MONTHLY_CENTS: '100', AI_MODEL_INPUT_CENTS_PER_M: '30', AI_MODEL_OUTPUT_CENTS_PER_M: '120' },
      onModel: async (_u, _opts) => {
        inFlight++;
        if (inFlight >= 2) releaseModel();
        await gateModel;
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title_zh: '研究题名' }) } }],
          usage: { prompt_tokens: 100, completion_tokens: 50 }
        });
      }
    });
    const jwt = await tokenFor(keyA, h.getNowSec());
    for (let i = 1; i <= 6; i++) {
      RECORDS[String(900 + i)] = { pmid: String(900 + i), doi: `10.1234/race-${i}`, title: `Race study ${i} 2026`, journalTitle: 'J', abstractText: ABSTRACT };
    }
    const promises = Array.from({ length: 6 }, (_, i) => h.call('/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwt, 'cf-connecting-ip': `198.51.100.${10 + i}` },
      body: JSON.stringify({ task: 'title', pmid: String(901 + i) })
    }));
    setTimeout(() => releaseModel(), 50);
    const results = await Promise.all(promises);
    const okCount = results.filter(r => r.status === 200).length;
    const exhaustedCount = results.filter(r => r.status === 429 && r.body.error === 'budget_exhausted').length;
    assert.equal(okCount, 2, `Expected exactly 2 concurrent wins under 2-cent cap, got ${okCount}: ${JSON.stringify(results.map(r => [r.status, r.body.error]))}`);
    assert.equal(exhaustedCount, 4);
    const dayRow = h.d1Wrap.row('day:2026-11-15');
    assert.equal(dayRow.reserved_cents, 0);
    assert(dayRow.spent_cents <= 2, 'Zero overspend invariant violated');

    // b) Exact last-unit race on BOTH day (199/200) and month (2999/3000) simultaneously:
    let releaseLast;
    const gateLast = new Promise(resolve => { releaseLast = resolve; });
    const inFlightChecks = [];
    const hLast = openHarness({
      jwksKeys: [keyA.jwk],
      envOverrides: { AI_BUDGET_DAILY_CENTS: '200', AI_BUDGET_MONTHLY_CENTS: '3000', AI_MODEL_INPUT_CENTS_PER_M: '30', AI_MODEL_OUTPUT_CENTS_PER_M: '120' },
      onModel: async (_u, opts) => {
        const sent = JSON.parse(opts.body);
        assert(Number.isSafeInteger(sent.max_tokens) && sent.max_tokens > 0, 'Upstream body must carry positive integer max_tokens');
        const dNow = hLast.d1Wrap.row('day:2026-11-15');
        const mNow = hLast.d1Wrap.row('month:2026-11');
        inFlightChecks.push({
          dayTotal: dNow.spent_cents + dNow.reserved_cents,
          monthTotal: mNow.spent_cents + mNow.reserved_cents
        });
        releaseLast();
        await gateLast;
        // Even if upstream claims huge usage, settlement caps at reserved 1 cent!
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title_zh: '最后额度研究' }) } }],
          usage: { prompt_tokens: 9000000, completion_tokens: 9000000 }
        });
      }
    });
    hLast.d1Wrap.db.prepare('INSERT INTO ai_budget_ledger (window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('day:2026-11-15', 'day', 200, 199, 0, Date.now());
    hLast.d1Wrap.db.prepare('INSERT INTO ai_budget_ledger (window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('month:2026-11', 'month', 3000, 2999, 0, Date.now());
    const jwtLast = await tokenFor(keyA, hLast.getNowSec());
    const lastPromises = Array.from({ length: 5 }, (_, i) => hLast.call('/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtLast, 'cf-connecting-ip': `198.51.100.${30 + i}` },
      body: JSON.stringify({ task: 'title', pmid: String(901 + i) })
    }));
    setTimeout(() => releaseLast(), 50);
    const lastResults = await Promise.all(lastPromises);
    assert.equal(lastResults.filter(r => r.status === 200).length, 1);
    assert.equal(lastResults.filter(r => r.status === 429 && r.body.error === 'budget_exhausted').length, 4);
    assert(inFlightChecks.length === 1 && inFlightChecks[0].dayTotal <= 200 && inFlightChecks[0].monthTotal <= 3000);
    const dEnd = hLast.d1Wrap.row('day:2026-11-15');
    const mEnd = hLast.d1Wrap.row('month:2026-11');
    assert.equal(dEnd.reserved_cents, 0);
    assert.equal(mEnd.reserved_cents, 0);
    assert.equal(dEnd.spent_cents, 200);
    assert.equal(mEnd.spent_cents, 3000);
    assert.equal(dEnd.anomaly_count, 1);
    assert.equal(mEnd.anomaly_count, 1);
  }

  // 6. Day cap (200) & Month cap (3000) boundaries, provable upper-bound reserve, capped settlement,
  //    atomic batch rollback, settlement unknown/failure, replay/tamper resistance, UTC transitions.
  {
    const h = openHarness({ jwksKeys: [keyA.jwk] });
    const cfg = h.ctx.budgetConfigStatus(h.env);
    assert.equal(cfg.configured, true);
    assert.equal(cfg.dailyCapCents, 200);
    assert.equal(cfg.monthlyCapCents, 3000);

    // Provable reserve upper bound = (UTF-8 JSON bytes + 64) * inputPrice + max_tokens * outputPrice;
    // invalid max_tokens or >512KiB body must fail closed.
    const pricedEnv = { ...h.env, AI_MODEL_INPUT_CENTS_PER_M: '100', AI_MODEL_OUTPUT_CENTS_PER_M: '400' };
    const sampleBody = { messages: [{ role: 'user', content: 'x'.repeat(10000) }], max_tokens: 10000 };
    const expectedReserve = Math.max(1, Math.ceil(((Buffer.byteLength(JSON.stringify(sampleBody), 'utf8') + 64) * 100 + 10000 * 400) / 1000000));
    assert.equal(h.ctx.estimateAIReserveCents(sampleBody, pricedEnv), expectedReserve);
    for (const badBody of [{ messages: [] }, { max_tokens: 0 }, { max_tokens: -5 }, { max_tokens: '100' }, { max_tokens: 1.5 }, { messages: [{ role: 'user', content: 'x'.repeat(530000) }], max_tokens: 100 }]) {
      const badRes = await h.ctx.reserveAIBudget(pricedEnv, badBody);
      assert.equal(badRes.ok, false);
    }

    // Verify all 6 model paths send positive integer max_tokens in upstream fetch body and reserve matches estimateAIReserveCents(sentBody).
    {
      const seenBodies = [];
      const hPaths = openHarness({
        jwksKeys: [keyA.jwk],
        envOverrides: { AI_MODEL_INPUT_CENTS_PER_M: '30', AI_MODEL_OUTPUT_CENTS_PER_M: '120' },
        onModel: (_u, fetchOpts) => {
          const parsed = JSON.parse(fetchOpts.body);
          seenBodies.push(parsed);
          assert(Number.isSafeInteger(parsed.max_tokens) && parsed.max_tokens > 0, 'Every model call must send positive integer max_tokens');
          const sys = parsed.messages[0].content || '';
          const usr = parsed.messages[1].content || '';
          if (sys.includes('one_line')) {
            return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
              title_zh: 'Alpha预防性试验', one_line: '预防性干预降低2年心血管事件。', design: '随机临床研究', limits: '需更大队列验证。', why_read: '提供斑块干预定量结果。',
              findings: [
                { text: '纳入598例患者。', quote: 'This randomized clinical study enrolled 598 patients with vulnerable coronary plaques.' },
                { text: '事件率5.5%对8.2%，P=0.039。', quote: 'Preventive intervention reduced events compared with medical therapy (5.5% versus 8.2%, P=0.039).' }
              ]
            }) } }] });
          }
          if (sys.includes('标题忠实译为中文')) {
            return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title_zh: 'Alpha预防性试验2026' }) } }] });
          }
          if (sys.includes('专业译者')) {
            return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
              title_zh: 'Alpha预防性试验2026',
              abstract_zh: '这项随机临床研究纳入598例冠状动脉易损斑块患者，评估2年靶血管失败主要终点。与药物治疗相比，预防性干预减少了事件发生（5.5%对8.2%，P=0.039）。随访期间未观察到安全性过量事件，相关结果仍需在更广泛的人群队列中进一步验证。'
            }) } }] });
          }
          return Response.json(makeModelPayload(usr));
        }
      });
      const jwtP = await tokenFor(keyA, hPaths.getNowSec());
      for (const [urlPath, payload] of allSixPosts) {
        const r = await hPaths.call(urlPath, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtP },
          body: JSON.stringify(payload)
        });
        assert.equal(r.status, 200);
      }
      assert(seenBodies.length >= 6);
      const resList = hPaths.d1Wrap.reservations();
      assert.equal(resList.length, seenBodies.length);
      for (let i = 0; i < seenBodies.length; i++) {
        assert.equal(resList[i].reserved_cents, hPaths.ctx.estimateAIReserveCents(seenBodies[i], hPaths.env));
      }
    }

    // Day boundary: 199 spent + 2-cent reserve -> blocked without leaking reservation or creating reservation row.
    h.d1Wrap.db.prepare('INSERT INTO ai_budget_ledger (window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('day:2026-11-15', 'day', 200, 199, 0, Date.now());
    h.d1Wrap.db.prepare('INSERT INTO ai_budget_ledger (window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('month:2026-11', 'month', 3000, 199, 0, Date.now());
    const bigBody = { messages: [{ role: 'user', content: 'x'.repeat(10000) }], max_tokens: 10000 };
    assert(h.ctx.estimateAIReserveCents(bigBody, h.env) >= 2);
    const dayBlocked = await h.ctx.reserveAIBudget(h.env, bigBody);
    assert.equal(dayBlocked.ok, false);
    assert.equal(dayBlocked.error, 'budget_exhausted');
    assert.equal(dayBlocked.window, 'day');
    assert.equal(h.d1Wrap.row('day:2026-11-15').reserved_cents, 0);
    assert.equal(h.d1Wrap.row('month:2026-11').reserved_cents, 0);
    assert.equal(h.d1Wrap.reservations().length, 0);

    // Month boundary atomic rollback: day row doesn't exist yet, month is at 2999/3000, reserve >= 2 ->
    // day upsert succeeds first inside batch, month upsert hits CHECK -> entire batch rolls back!
    h.d1Wrap.db.prepare('DELETE FROM ai_budget_ledger WHERE window_key = ?').run('day:2026-11-15');
    h.d1Wrap.db.prepare('UPDATE ai_budget_ledger SET spent_cents = 2999 WHERE window_key = ?').run('month:2026-11');
    const rollbacksBefore = h.d1Wrap.state.rollbacks;
    const monthBlocked = await h.ctx.reserveAIBudget(h.env, bigBody);
    assert.equal(monthBlocked.ok, false);
    assert.equal(monthBlocked.error, 'budget_exhausted');
    assert.equal(monthBlocked.window, 'month');
    assert.equal(h.d1Wrap.row('day:2026-11-15'), null, 'Day row creation must be rolled back atomically');
    assert.equal(h.d1Wrap.row('month:2026-11').reserved_cents, 0);
    assert.equal(h.d1Wrap.reservations().length, 0, 'No reservation row may remain after atomic rollback');
    assert(h.d1Wrap.state.rollbacks > rollbacksBefore, 'Batch transaction must have rolled back');

    // Settlement: smaller usage refunds difference; excessive usage caps at reservation + records anomaly;
    // null/failure charges full reserve; duplicate & tampered replay produce zero extra spend.
    h.d1Wrap.db.prepare('DELETE FROM ai_budget_ledger').run();
    h.d1Wrap.db.prepare('DELETE FROM ai_budget_reservations').run();
    const r1 = await h.ctx.reserveAIBudget(pricedEnv, { messages: [{ role: 'user', content: 'a'.repeat(40000) }], max_tokens: 10000 });
    assert.equal(r1.ok, true);
    assert(typeof r1.reservationId === 'string' && r1.reservationId.length > 0);
    assert(r1.cents >= 6, 'Reserve should cover byte upper-bound input + max_tokens output');
    assert.equal(h.d1Wrap.row('day:2026-11-15').reserved_cents, r1.cents);
    assert.equal(h.d1Wrap.reservation(r1.reservationId).status, 'reserved');
    const s1 = await h.ctx.settleAIBudget(pricedEnv, r1, { prompt_tokens: 1000, completion_tokens: 500 });
    assert.equal(s1.settled, true);
    assert.equal(s1.actualCents, 1);
    assert.equal(s1.cappedExcess, false);
    assert.equal(h.d1Wrap.row('day:2026-11-15').spent_cents, 1);
    assert.equal(h.d1Wrap.row('day:2026-11-15').reserved_cents, 0);
    assert.equal(h.d1Wrap.reservation(r1.reservationId).status, 'settled');
    assert.equal(h.d1Wrap.reservation(r1.reservationId).actual_cents, 1);
    // Double settle on same JS object is a no-op.
    const s1Again = await h.ctx.settleAIBudget(pricedEnv, r1, { prompt_tokens: 9999999, completion_tokens: 9999999 });
    assert.equal(s1Again.alreadySettled, true);
    assert.equal(h.d1Wrap.row('day:2026-11-15').spent_cents, 1);
    // Replay with cloned/unsettled JS object carrying same reservationId -> zero extra billing!
    const s1Replay = await h.ctx.settleAIBudget(pricedEnv, { ...r1, settled: false }, { prompt_tokens: 1000, completion_tokens: 500 });
    assert.equal(s1Replay.ok, false);
    assert.equal(s1Replay.settled, false);
    assert.equal(s1Replay.error, 'budget_settlement_unknown');
    assert.equal(h.d1Wrap.row('day:2026-11-15').spent_cents, 1);

    // Actual usage larger than reserve: capped to r2.cents (1) and records anomaly_count + capped_excess!
    const r2 = await h.ctx.reserveAIBudget(pricedEnv, { messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 });
    assert.equal(r2.ok, true);
    assert.equal(r2.cents, 1);
    // Tampered parameters (wrong dayKey / monthKey / cents) on unsettled reservation -> zero changes, reservation stays 'reserved'!
    for (const tampered of [
      { ...r2, dayKey: 'day:2026-11-16' },
      { ...r2, monthKey: 'month:2026-12' },
      { ...r2, cents: 99 }
    ]) {
      const sTamper = await h.ctx.settleAIBudget(pricedEnv, tampered, { input_tokens: 100, output_tokens: 50 });
      assert.equal(sTamper.ok, false);
      assert.equal(sTamper.settled, false);
      assert.equal(sTamper.error, 'budget_settlement_unknown');
      assert.equal(h.d1Wrap.row('day:2026-11-15').spent_cents, 1);
      assert.equal(h.d1Wrap.row('day:2026-11-15').reserved_cents, 1);
      assert.equal(h.d1Wrap.reservation(r2.reservationId).status, 'reserved');
    }
    const s2 = await h.ctx.settleAIBudget(pricedEnv, r2, { input_tokens: 500000, output_tokens: 250000 });
    assert.equal(s2.settled, true);
    assert.equal(s2.actualCents, 1, 'Settlement must cap at reserved cents');
    assert.equal(s2.cappedExcess, true);
    assert.equal(h.d1Wrap.row('day:2026-11-15').spent_cents, 2);
    assert.equal(h.d1Wrap.row('day:2026-11-15').reserved_cents, 0);
    assert.equal(h.d1Wrap.row('day:2026-11-15').anomaly_count, 1);
    assert.equal(h.d1Wrap.row('month:2026-11').anomaly_count, 1);
    assert.equal(h.d1Wrap.reservation(r2.reservationId).capped_excess, 1);
    assert.equal(h.d1Wrap.reservation(r2.reservationId).actual_cents, 1);

    // Null usage (timeout / failure): conservatively charges full reservation.
    const r3 = await h.ctx.reserveAIBudget(pricedEnv, { messages: [{ role: 'user', content: 'a'.repeat(40000) }], max_tokens: 5000 });
    assert.equal(r3.ok, true);
    const s3 = await h.ctx.settleAIBudget(pricedEnv, r3, null);
    assert.equal(s3.actualCents, r3.cents);
    assert.equal(h.d1Wrap.row('day:2026-11-15').spent_cents, 2 + r3.cents);
    assert.equal(h.d1Wrap.row('day:2026-11-15').reserved_cents, 0);

    // Settlement write failure / unknown outcome: keeps reservation un-released, does not set r4.settled,
    // and POST /api/ai returns 503 budget_settlement_unknown without triggering withRetry second paid call!
    const r4 = await h.ctx.reserveAIBudget(pricedEnv, { messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 });
    assert.equal(r4.ok, true);
    h.d1Wrap.state.failResult = true;
    const s4Fail = await h.ctx.settleAIBudget(pricedEnv, r4, { prompt_tokens: 10, completion_tokens: 10 });
    h.d1Wrap.state.failResult = false;
    assert.equal(s4Fail.ok, false);
    assert.equal(s4Fail.settled, false);
    assert.equal(s4Fail.error, 'budget_settlement_unknown');
    assert.equal(r4.settled, false);
    assert.equal(h.d1Wrap.reservation(r4.reservationId).status, 'reserved');
    assert.equal(h.d1Wrap.row('day:2026-11-15').reserved_cents, r4.cents);
    // Reconcile r4 cleanly now:
    const s4Recover = await h.ctx.settleAIBudget(pricedEnv, r4, { prompt_tokens: 10, completion_tokens: 10 });
    assert.equal(s4Recover.ok, true);
    assert.equal(s4Recover.settled, true);
    assert.equal(h.d1Wrap.row('day:2026-11-15').reserved_cents, 0);

    // End-to-end settlement unknown during POST /api/ai (with retryable invalid JSON from model):
    // must NOT trigger a second upstream call via withRetry and must return 503 budget_settlement_unknown!
    const hUnknown = openHarness({
      jwksKeys: [keyA.jwk],
      d1Opts: { failBatchUnknown: (_sql, stmts) => Array.isArray(stmts) && stmts.some(s => s && /UPDATE ai_budget_ledger/i.test(s._sql)) },
      onModel: () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{bad-json' } }] })
    });
    const jwtU = await tokenFor(keyA, hUnknown.getNowSec());
    const rUnknown = await hUnknown.call('/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtU },
      body: JSON.stringify({ task: 'title', pmid: '111' })
    });
    assert.equal(rUnknown.status, 503);
    assert.equal(rUnknown.body.error, 'budget_settlement_unknown');
    assert.equal(hUnknown.stats.model, 1, 'withRetry must NOT make a second paid call after settlement unknown');

    // UTC day & month transition.
    h.setNowMs(Date.UTC(2026, 10, 30, 23, 59, 59));
    const rNov = await h.ctx.reserveAIBudget(h.env, { messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 });
    assert.equal(rNov.dayKey, 'day:2026-11-30');
    assert.equal(rNov.monthKey, 'month:2026-11');
    h.setNowMs(Date.UTC(2026, 11, 1, 0, 0, 1));
    await h.ctx.settleAIBudget(h.env, rNov, null);
    assert.equal(h.d1Wrap.row('day:2026-11-30').reserved_cents, 0);
    assert.equal(h.d1Wrap.row('day:2026-11-30').spent_cents, rNov.cents);
    const rDec = await h.ctx.reserveAIBudget(h.env, { messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 });
    assert.equal(rDec.dayKey, 'day:2026-12-01');
    assert.equal(rDec.monthKey, 'month:2026-12');
    await h.ctx.settleAIBudget(h.env, rDec, { prompt_tokens: 0, completion_tokens: 0 });
    assert.equal(h.d1Wrap.row('day:2026-12-01').spent_cents, 0);
    assert.equal(h.d1Wrap.row('day:2026-12-01').reserved_cents, 0);
  }

  // 7. Missing AI_BUDGET_DB, missing/zero/invalid pricing, or D1 errors -> fail-closed 503 budget_unavailable (never falls back to KV!).
  {
    const hNoD1 = openHarness({ jwksKeys: [keyA.jwk], noD1: true });
    const jwtNoD1 = await tokenFor(keyA, hNoD1.getNowSec());
    for (const [urlPath, payload] of allSixPosts) {
      const r = await hNoD1.call(urlPath, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtNoD1 },
        body: JSON.stringify(payload)
      });
      assert.equal(r.status, 503);
      assert.equal(r.body.error, 'budget_unavailable');
    }
    assert.equal(hNoD1.stats.model, 0);
    assert.equal(hNoD1.stats.kvWrites, 0);

    const hErr = openHarness({ jwksKeys: [keyA.jwk], d1Opts: { throwQuery: true } });
    const jwtErr = await tokenFor(keyA, hErr.getNowSec());
    const rErr = await hErr.call('/api/ql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtErr },
      body: JSON.stringify({ pmid: '111' })
    });
    assert.equal(rErr.status, 503);
    assert.equal(rErr.body.error, 'budget_unavailable');
    assert.equal(hErr.stats.model, 0);

    // Invalid cap env var fails closed.
    const hBadCap = openHarness({ jwksKeys: [keyA.jwk], envOverrides: { AI_BUDGET_DAILY_CENTS: '-5' } });
    const jwtBad = await tokenFor(keyA, hBadCap.getNowSec());
    const rBad = await hBadCap.call('/api/ql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtBad },
      body: JSON.stringify({ pmid: '111' })
    });
    assert.equal(rBad.status, 503);
    assert.equal(rBad.body.error, 'budget_unavailable');

    // Missing / 0 / negative / non-integer pricing vars fail closed in checkAIBudgetAvailable, reserveAIBudget, status, and POST!
    const badPricingEnvs = [
      { AI_MODEL_INPUT_CENTS_PER_M: undefined },
      { AI_MODEL_OUTPUT_CENTS_PER_M: undefined },
      { AI_MODEL_INPUT_CENTS_PER_M: '' },
      { AI_MODEL_INPUT_CENTS_PER_M: '0' },
      { AI_MODEL_OUTPUT_CENTS_PER_M: '0' },
      { AI_MODEL_INPUT_CENTS_PER_M: '-10' },
      { AI_MODEL_OUTPUT_CENTS_PER_M: 'abc' },
      { AI_MODEL_INPUT_CENTS_PER_M: '12.5' }
    ];
    for (const override of badPricingEnvs) {
      const hp = openHarness({ jwksKeys: [keyA.jwk], envOverrides: override });
      assert.equal(hp.ctx.budgetConfigStatus(hp.env).configured, false);
      const avail = await hp.ctx.checkAIBudgetAvailable(hp.env);
      assert.equal(avail.ok, false);
      assert.equal(avail.status, 503);
      assert.equal(avail.error, 'budget_unavailable');
      const res = await hp.ctx.reserveAIBudget(hp.env, { messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 });
      assert.equal(res.ok, false);
      assert.equal(res.status, 503);
      assert.equal(res.error, 'budget_unavailable');
      const jwtP = await tokenFor(keyA, hp.getNowSec());
      const st = await hp.call('/api/ai?task=status', { headers: { 'cf-access-jwt-assertion': jwtP } });
      assert.equal(st.body.budgetConfigured, false);
      assert.equal(st.body.canGenerate, false);
      const postRes = await hp.call('/api/ql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtP },
        body: JSON.stringify({ pmid: '111' })
      });
      assert.equal(postRes.status, 503);
      assert.equal(postRes.body.error, 'budget_unavailable');
      assert.equal(hp.stats.model, 0);
    }
  }

  // 8. Secondary KV rate limits (DAILY_CAP, IP_CAP, MODEL_CALL_CAP) remain active for authenticated callers.
  {
    const h = openHarness({ jwksKeys: [keyA.jwk], envOverrides: { DAILY_CAP: '1', IP_CAP: '10', MODEL_CALL_CAP: '10' } });
    const jwt = await tokenFor(keyA, h.getNowSec());
    const first = await h.call('/api/ql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwt },
      body: JSON.stringify({ pmid: '111' })
    });
    assert.equal(first.status, 200);
    const second = await h.call('/api/ql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwt },
      body: JSON.stringify({ pmid: '222' })
    });
    assert.equal(second.status, 429);
    assert.equal(second.body.error, 'daily_cap');

    const hIp = openHarness({ jwksKeys: [keyA.jwk], envOverrides: { DAILY_CAP: '10', IP_CAP: '1', MODEL_CALL_CAP: '10' } });
    const jwtIp = await tokenFor(keyA, hIp.getNowSec());
    assert.equal((await hIp.call('/api/ql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtIp, 'cf-connecting-ip': '203.0.113.5' },
      body: JSON.stringify({ pmid: '111' })
    })).status, 200);
    const ipCap = await hIp.call('/api/ql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtIp, 'cf-connecting-ip': '203.0.113.5' },
      body: JSON.stringify({ pmid: '222' })
    });
    assert.equal(ipCap.status, 429);
    assert.equal(ipCap.body.error, 'ip_cap');
  }

  // 9. Provider failure conservatively charges full reservation and releases reserved_cents.
  {
    const h = openHarness({
      jwksKeys: [keyA.jwk],
      onModel: () => Response.json({ error: 'synthetic-upstream-err' }, { status: 500 })
    });
    const jwt = await tokenFor(keyA, h.getNowSec());
    const res = await h.call('/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwt },
      body: JSON.stringify({ task: 'title', pmid: '111' })
    });
    assert.equal(res.status, 502);
    assert.equal(res.body.detail, 'provider_unavailable');
    const dayRow = h.d1Wrap.row('day:2026-11-15');
    assert(dayRow && dayRow.spent_cents >= 1);
    assert.equal(dayRow.reserved_cents, 0);
  }

  // 10. Committed-but-lost-receipt (D1 settled, response lost) writes 24h KV pending-reconcile lock per kvKey:
  //     - First POST -> 503 budget_settlement_unknown (model=1, reservation=1, D1 status='settled')
  //     - Subsequent GET -> canGenerate === false + readable Chinese reason
  //     - Subsequent POST -> 409 budget_reconcile_pending (model still 1, reservation still 1, reader caps untouched)
  //     - Unrelated kvKeys stay unaffected; expiry or manual lock removal restores generation; cache hits still return 200.
  {
    let dropSettlementReceipt = true;
    const h = openHarness({
      jwksKeys: [keyA.jwk],
      usage: { prompt_tokens: 1000, completion_tokens: 500 },
      d1Opts: {
        failBatchUnknown: (_sql, stmts) =>
          dropSettlementReceipt && Array.isArray(stmts) && stmts.some(s => s && /UPDATE ai_budget_ledger/i.test(s._sql))
      }
    });
    const jwt = await tokenFor(keyA, h.getNowSec());
    const firstPost = await h.call('/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwt, 'cf-connecting-ip': '198.51.100.77' },
      body: JSON.stringify({ task: 'study', pmid: '111' })
    });
    assert.equal(firstPost.status, 503);
    assert.equal(firstPost.body.error, 'budget_settlement_unknown');
    assert.equal(firstPost.body.canGenerate, false);
    assert.equal(firstPost.body.reconcilePending, true);
    assert.equal(h.stats.model, 1);
    const resAfterFirst = h.d1Wrap.reservations();
    assert.equal(resAfterFirst.length, 1);
    assert.equal(resAfterFirst[0].status, 'settled', 'D1 already committed settled despite lost receipt');
    assert.equal(h.d1Wrap.row('day:2026-11-15').reserved_cents, 0);
    assert(h.d1Wrap.row('day:2026-11-15').spent_cents >= 1);
    assert(h.stores.has('ai:reconcile:study:v1:pmid:111'), '24h KV reconcile lock must be stored');

    // Recover D1 connectivity; lock must still protect against second paid call on the same kvKey.
    dropSettlementReceipt = false;
    const getLocked = await h.call('/api/ai?task=study&k=pmid:111');
    assert.equal(getLocked.status, 200);
    assert.equal(getLocked.body.found, false);
    assert.equal(getLocked.body.canGenerate, false, 'Locked GET miss must not return canGenerate:true');
    assert.equal(getLocked.body.reconcilePending, true);
    assert.equal(getLocked.body.taskStatus, 'failed');
    assert.equal(getLocked.body.task.error, 'budget_reconcile_pending');
    assert(typeof getLocked.body.reason === 'string' && getLocked.body.reason.includes('待核对'));

    const dayKeyCountBefore = h.stores.get('cap:2026-11-15');
    const secondPost = await h.call('/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwt, 'cf-connecting-ip': '198.51.100.77' },
      body: JSON.stringify({ task: 'study', pmid: '111' })
    });
    assert.equal(secondPost.status, 409);
    assert.equal(secondPost.body.error, 'budget_reconcile_pending');
    assert.equal(secondPost.body.canGenerate, false);
    assert.equal(secondPost.body.reconcilePending, true);
    assert(typeof secondPost.body.reason === 'string' && secondPost.body.reason.includes('待核对'));
    assert.equal(h.stats.model, 1, 'Locked second POST must not call model');
    assert.equal(h.d1Wrap.reservations().length, 1, 'Locked second POST must not create D1 reservation');
    assert.equal(h.stores.get('cap:2026-11-15'), dayKeyCountBefore, 'Locked second POST must not consume reader cap');

    // Unrelated task keys and global status remain unaffected.
    const statusOk = await h.call('/api/ai?task=status', { headers: { 'cf-access-jwt-assertion': jwt } });
    assert.equal(statusOk.body.canGenerate, true);
    const otherGet = await h.call('/api/ai?task=study&k=pmid:222');
    assert.equal(otherGet.body.canGenerate, true);
    const otherStudy = await h.call('/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwt },
      body: JSON.stringify({ task: 'study', pmid: '222' })
    });
    assert.equal(otherStudy.status, 200);
    const otherQl = await h.call('/api/ql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwt },
      body: JSON.stringify({ pmid: '111' })
    });
    assert.equal(otherQl.status, 200);
    assert.equal(h.stats.model, 3);
    assert.equal(h.d1Wrap.reservations().length, 3);

    // Deleting only the advisory KV lock MUST NOT unlock GET or POST when D1 still holds reconcile_pending = 1.
    h.stores.delete('ai:reconcile:study:v1:pmid:111');
    h.stores.delete('ai:task:study:v1:pmid:111');
    const getStillLocked = await h.call('/api/ai?task=study&k=pmid:111');
    assert.equal(getStillLocked.body.canGenerate, false);
    assert.equal(getStillLocked.body.reconcilePending, true);
    assert.equal(getStillLocked.body.reservationId, resAfterFirst[0].reservation_id);
    const postStillLocked = await h.call('/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwt },
      body: JSON.stringify({ task: 'study', pmid: '111' })
    });
    assert.equal(postStillLocked.status, 409);
    assert.equal(postStillLocked.body.error, 'budget_reconcile_pending');
    assert.equal(h.stats.model, 3, 'Deleting KV lock must not permit second paid model call');

    // Manual D1 reconciliation clears reconcile_pending = 0 and immediately restores GET & POST.
    h.d1Wrap.db.prepare('UPDATE ai_budget_reservations SET reconcile_pending = 0, updated_at = ? WHERE reservation_id = ?')
      .run(Date.now(), resAfterFirst[0].reservation_id);
    const getCleared = await h.call('/api/ai?task=study&k=pmid:111');
    assert.equal(getCleared.body.canGenerate, true);
    assert.equal(getCleared.body.taskStatus, 'idle');
    const postCleared = await h.call('/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwt },
      body: JSON.stringify({ task: 'study', pmid: '111' })
    });
    assert.equal(postCleared.status, 200);
    assert.equal(postCleared.body.found, true);

    // Cover all 6 generation paths (ql, translate, title, brief[digest+huddle], study, compare)
    // for D1 reconcile lock (both committed-lost-receipt AND pre-commit failure), no auto-expiry after 24h,
    // manual D1 reconciliation recovery, and cache-hit compatibility.
    const sixLockCases = [
      {
        name: 'ql',
        postUrl: '/api/ql',
        postBody: { pmid: '111' },
        getUrl: '/api/ql?k=pmid:111',
        kvKey: 'ql:pmid:111',
        cacheVal: { title_zh: '缓存', one_line: '一行', design: '设计', limits: '局限', why_read: '原因', findings: [{ text: 'a', quote: 'b'.repeat(12) }, { text: 'c', quote: 'd'.repeat(12) }] },
        field: 'ql',
        expectCanGenOnHit: true
      },
      {
        name: 'translate',
        postUrl: '/api/ai',
        postBody: { task: 'translate', pmid: '111' },
        getUrl: '/api/ai?task=translate&k=pmid:111',
        kvKey: 'tr:v2:pmid:111',
        cacheVal: { title_zh: '题名', abstract_zh: '中文摘要'.repeat(20) },
        field: 'tr',
        expectCanGenOnHit: true
      },
      {
        name: 'title',
        postUrl: '/api/ai',
        postBody: { task: 'title', pmid: '111' },
        getUrl: '/api/ai?task=title&k=pmid:111',
        kvKey: 'tt:pmid:111',
        cacheVal: { title_zh: '仅标题译文' },
        field: 'tt',
        expectCanGenOnHit: true
      },
      {
        name: 'brief-digest',
        postUrl: '/api/ai',
        postBody: { task: 'brief', mode: 'digest', items: [{ pmid: '111' }, { pmid: '222' }] },
        getUrl: '/api/ai?task=brief&mode=digest&keys=' + encodeURIComponent(JSON.stringify(['pmid:111', 'pmid:222'])),
        kvKey: 'br:digest:' + await h.ctx.sha('pmid:111|pmid:222'),
        cacheVal: { theme: '主题', papers: [{ n: 1, point: '一' }, { n: 2, point: '二' }], refs: [{ n: 1, title: 'A' }, { n: 2, title: 'B' }], compare: '对比', questions: ['q1', 'q2', 'q3'], caveat: '边界' },
        field: 'brief',
        expectCanGenOnHit: false
      },
      {
        name: 'brief-huddle',
        postUrl: '/api/ai',
        postBody: { task: 'brief', mode: 'huddle', items: [{ pmid: '111' }, { pmid: '222' }] },
        getUrl: '/api/ai?task=brief&mode=huddle&keys=' + encodeURIComponent(JSON.stringify(['pmid:111', 'pmid:222'])),
        kvKey: 'br:huddle:' + await h.ctx.sha('pmid:111|pmid:222'),
        cacheVal: { theme: '主题', papers: [{ n: 1, point: '一' }, { n: 2, point: '二' }], refs: [{ n: 1, title: 'A' }, { n: 2, title: 'B' }], compare: '对比', questions: ['q1', 'q2', 'q3'], caveat: '边界' },
        field: 'brief',
        expectCanGenOnHit: false
      },
      {
        name: 'study',
        postUrl: '/api/ai',
        postBody: { task: 'study', pmid: '901' },
        getUrl: '/api/ai?task=study&k=pmid:901',
        kvKey: 'study:v1:pmid:901',
        cacheVal: null,
        field: 'study',
        expectCanGenOnHit: true
      },
      {
        name: 'compare',
        postUrl: '/api/ai',
        postBody: { task: 'compare', items: [{ pmid: '901' }, { pmid: '902' }] },
        getUrl: '/api/ai?task=compare&keys=' + encodeURIComponent(JSON.stringify(['pmid:901', 'pmid:902'])),
        kvKey: 'compare:v1:' + await h.ctx.sha(JSON.stringify(['pmid:901', 'pmid:902'])),
        cacheVal: null,
        field: 'compare',
        expectCanGenOnHit: true
      }
    ];
    for (const tc of sixLockCases) {
      let dropThis = true;
      const h6 = openHarness({
        jwksKeys: [keyA.jwk],
        usage: { prompt_tokens: 100, completion_tokens: 50 },
        d1Opts: {
          failBatchUnknown: (_sql, stmts) =>
            dropThis && Array.isArray(stmts) && stmts.some(s => s && /UPDATE ai_budget_ledger/i.test(s._sql))
        }
      });
      const jwt6 = await tokenFor(keyA, h6.getNowSec());
      const p1 = await h6.call(tc.postUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwt6 },
        body: JSON.stringify(tc.postBody)
      });
      assert.equal(p1.status, 503, `${tc.name} first POST must be 503`);
      assert.equal(p1.body.error, 'budget_settlement_unknown', `${tc.name} error`);
      assert.equal(h6.stats.model, 1, `${tc.name} model count after 1st POST`);
      const resRows6 = h6.d1Wrap.reservations();
      assert.equal(resRows6.length, 1, `${tc.name} reservation count after 1st POST`);
      assert.equal(resRows6[0].status, 'settled', `${tc.name} committed settled`);
      assert.equal(resRows6[0].task_key, tc.kvKey, `${tc.name} D1 lock carries task_key`);
      assert.equal(resRows6[0].reconcile_pending, 1, `${tc.name} D1 lock carries reconcile_pending=1`);
      assert(typeof resRows6[0].reservation_id === 'string' && resRows6[0].reservation_id.length > 0);

      dropThis = false;
      const gLocked = await h6.call(tc.getUrl);
      assert.equal(gLocked.status, 200);
      assert.equal(gLocked.body.found, false);
      assert.equal(gLocked.body.canGenerate, false, `${tc.name} locked GET must return canGenerate:false`);
      assert.equal(gLocked.body.reconcilePending, true);
      assert.equal(gLocked.body.reservationId, resRows6[0].reservation_id);
      assert(typeof gLocked.body.reason === 'string' && gLocked.body.reason.length > 0);

      // Anonymous POST on locked key still fails closed with 403 login_required.
      const anonLockedPost = await h6.call(tc.postUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(tc.postBody)
      });
      assert.equal(anonLockedPost.status, 403);
      assert.equal(anonLockedPost.body.error, 'login_required');

      const p2 = await h6.call(tc.postUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwt6 },
        body: JSON.stringify(tc.postBody)
      });
      assert.equal(p2.status, 409, `${tc.name} second POST must be 409`);
      assert.equal(p2.body.error, 'budget_reconcile_pending');
      assert.equal(p2.body.canGenerate, false);
      assert.equal(p2.body.reservationId, resRows6[0].reservation_id);
      assert.equal(h6.stats.model, 1, `${tc.name} second POST must not call model`);
      assert.equal(h6.d1Wrap.reservations().length, 1, `${tc.name} second POST must not reserve D1`);

      // When cache exists (found: true), even if lock exists, GET & POST return cached result per original contract.
      if (tc.cacheVal) {
        h6.stores.set(tc.kvKey, JSON.stringify(tc.cacheVal));
        const gHit = await h6.call(tc.getUrl);
        assert.equal(gHit.status, 200);
        assert.equal(gHit.body.found, true);
        assert(gHit.body[tc.field]);
        if (tc.expectCanGenOnHit) assert.equal(gHit.body.canGenerate, true);
        else assert.equal('canGenerate' in gHit.body, false);
        const pHit = await h6.call(tc.postUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(tc.postBody)
        });
        assert.equal(pHit.status, 200);
        assert.equal(pHit.body.cached, true);
        h6.stores.delete(tc.kvKey);
      }

      // Advance clock past 24h+ -> D1 lock MUST NOT auto-expire! Only manual D1 reconciliation releases it.
      h6.setNowMs(Date.UTC(2026, 10, 17, 12, 0, 1));
      const jwtLater = await tokenFor(keyA, h6.getNowSec());
      const gStillBlocked = await h6.call(tc.getUrl);
      assert.equal(gStillBlocked.status, 200);
      assert.equal(gStillBlocked.body.canGenerate, false, `${tc.name} D1 lock must NOT auto-expire after 24h`);
      assert.equal(gStillBlocked.body.reconcilePending, true);
      const pStillBlocked = await h6.call(tc.postUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtLater },
        body: JSON.stringify(tc.postBody)
      });
      assert.equal(pStillBlocked.status, 409, `${tc.name} POST remains 409 until manual D1 reconciliation`);
      assert.equal(h6.stats.model, 1);

      // Manual D1 reconciliation restores GET & POST.
      h6.d1Wrap.db.prepare('UPDATE ai_budget_reservations SET reconcile_pending = 0, updated_at = ? WHERE reservation_id = ?')
        .run(Date.now(), resRows6[0].reservation_id);
      const gRecovered = await h6.call(tc.getUrl);
      assert.equal(gRecovered.status, 200);
      assert.equal(gRecovered.body.found, false);
      if (tc.expectCanGenOnHit) assert.equal(gRecovered.body.canGenerate, true, `${tc.name} GET recovers after manual D1 reconciliation`);
      assert.equal(gRecovered.body.reconcilePending, undefined);
      const pRecovered = await h6.call(tc.postUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtLater },
        body: JSON.stringify(tc.postBody)
      });
      assert.equal(pRecovered.status, 200, `${tc.name} POST succeeds after manual D1 reconciliation`);
      assert.equal(h6.stats.model, 2);
    }
  }

  // 11. Atomic D1 task_key occupation & concurrency:
  //     a) N concurrent reserveAIBudget calls for the same AI_TASK_KEY: exactly 1 succeeds, N-1 return 409,
  //        zero leaked reserved_cents or duplicate reservation rows.
  //     b) N concurrent HTTP POST requests across all 6 paths with stale KV (always returns null) and failing KV lock writes:
  //        only 1 wins and calls model; N-1 receive 409 with zero extra model calls or D1 reservations.
  {
    const h = openHarness({ jwksKeys: [keyA.jwk] });
    const envWithTask = { ...h.env, AI_TASK_KEY: 'tt:pmid:111' };
    const sampleBody = { messages: [{ role: 'user', content: 'concurrent task key test' }], max_tokens: 100 };
    const concurrentRes = await Promise.all(
      Array.from({ length: 6 }, () => h.ctx.reserveAIBudget(envWithTask, sampleBody))
    );
    const winners = concurrentRes.filter(r => r.ok);
    const conflicts = concurrentRes.filter(r => !r.ok && r.status === 409);
    assert.equal(winners.length, 1, `Expected exactly 1 winner for concurrent AI_TASK_KEY reserve, got ${winners.length}`);
    assert.equal(conflicts.length, 5, `Expected 5 409 conflicts, got ${JSON.stringify(concurrentRes)}`);
    assert.equal(h.d1Wrap.reservations().length, 1);
    assert.equal(h.d1Wrap.reservations()[0].task_key, 'tt:pmid:111');
    assert.equal(h.d1Wrap.reservations()[0].reservation_id, winners[0].reservationId);
    assert.equal(h.d1Wrap.row('day:2026-11-15').reserved_cents, winners[0].cents);
    assert.equal(h.d1Wrap.row('month:2026-11').reserved_cents, winners[0].cents);

    // After settlement, the same AI_TASK_KEY can be reserved cleanly again.
    const settled = await h.ctx.settleAIBudget(envWithTask, winners[0], { prompt_tokens: 10, completion_tokens: 10 });
    assert.equal(settled.settled, true);
    const nextRes = await h.ctx.reserveAIBudget(envWithTask, sampleBody);
    assert.equal(nextRes.ok, true);
    assert.notEqual(nextRes.reservationId, winners[0].reservationId);
    // Releasing unused reservation (0 model calls) frees ledger & task_key cleanly.
    const rel = await h.ctx.releaseAIBudget(envWithTask, nextRes);
    assert.equal(rel.ok, true);
    assert.equal(rel.released, true);
    assert.equal(h.d1Wrap.reservation(nextRes.reservationId).status, 'released');
    assert.equal(h.d1Wrap.reservation(nextRes.reservationId).actual_cents, 0);
    assert.equal(h.d1Wrap.row('day:2026-11-15').reserved_cents, 0);

    // End-to-end concurrent HTTP POST with stale KV reads (null) and failing KV lock writes:
    const sixConcurrentPaths = [
      ['/api/ql', { pmid: '111' }],
      ['/api/ai', { task: 'translate', pmid: '111' }],
      ['/api/ai', { task: 'title', pmid: '111' }],
      ['/api/ai', { task: 'brief', mode: 'digest', items: [{ pmid: '111' }, { pmid: '222' }] }],
      ['/api/ai', { task: 'brief', mode: 'huddle', items: [{ pmid: '111' }, { pmid: '222' }] }],
      ['/api/ai', { task: 'study', pmid: '901' }],
      ['/api/ai', { task: 'compare', items: [{ pmid: '901' }, { pmid: '902' }] }]
    ];
    for (const [urlPath, payload] of sixConcurrentPaths) {
      let releaseModel;
      const modelGate = new Promise(resolve => { releaseModel = resolve; });
      const hc = openHarness({
        jwksKeys: [keyA.jwk],
        onModel: async (_u, fetchOpts) => {
          await modelGate;
          const body = JSON.parse(fetchOpts.body);
          const sys = body.messages[0].content || '';
          const usr = body.messages[1].content || '';
          if (sys.includes('one_line')) {
            return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
              title_zh: 'Alpha预防性试验', one_line: '预防性干预降低2年心血管事件。', design: '随机临床研究', limits: '需更大队列验证。', why_read: '提供斑块干预定量结果。',
              findings: [
                { text: '纳入598例患者。', quote: 'This randomized clinical study enrolled 598 patients with vulnerable coronary plaques.' },
                { text: '事件率5.5%对8.2%，P=0.039。', quote: 'Preventive intervention reduced events compared with medical therapy (5.5% versus 8.2%, P=0.039).' }
              ]
            }) } }] });
          }
          if (sys.includes('标题忠实译为中文')) {
            return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title_zh: 'Alpha预防性试验2026' }) } }] });
          }
          if (sys.includes('专业译者')) {
            return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
              title_zh: 'Alpha预防性试验2026',
              abstract_zh: '这项随机临床研究纳入598例冠状动脉易损斑块患者，评估2年靶血管失败主要终点。与药物治疗相比，预防性干预减少了事件发生（5.5%对8.2%，P=0.039）。随访期间未观察到安全性过量事件，相关结果仍需在更广泛的人群队列中进一步验证。'
            }) } }] });
          }
          return Response.json(makeModelPayload(usr));
        }
      });
      // Inject stale KV null reads and failing KV lock/reconcile writes!
      const staleFailingKv = {
        get: async (k, type) => {
          if (k.startsWith('lock:') || k.startsWith('ai:task:') || k.startsWith('ai:reconcile:')) return null;
          return hc.env.QL_KV.get(k, type);
        },
        put: async (k, v, o) => {
          if (k.startsWith('lock:') || k.startsWith('ai:task:') || k.startsWith('ai:reconcile:')) {
            throw new Error('synthetic KV write failure');
          }
          return hc.env.QL_KV.put(k, v, o);
        },
        delete: async k => hc.env.QL_KV.delete(k)
      };
      const envDegradedKv = { ...hc.env, QL_KV: staleFailingKv };
      const jwtC = await tokenFor(keyA, hc.getNowSec());
      const reqs = Array.from({ length: 4 }, (_, i) =>
        hc.ctx.worker.fetch(new Request('https://site.fixture' + urlPath, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtC, 'cf-connecting-ip': `198.51.100.${50 + i}` },
          body: JSON.stringify(payload)
        }), envDegradedKv).then(async res => ({ status: res.status, body: await res.json() }))
      );
      setTimeout(() => releaseModel(), 30);
      const resps = await Promise.all(reqs);
      assert.equal(resps.filter(r => r.status === 200).length, 1, `Concurrent ${payload.task || 'ql'} must have 1 winner: ${JSON.stringify(resps)}`);
      assert.equal(resps.filter(r => r.status === 409).length, 3, `Concurrent ${payload.task || 'ql'} must return 409 to others`);
      assert.equal(hc.stats.model, 1, `Concurrent ${payload.task || 'ql'} must call model only once`);
      assert.equal(hc.d1Wrap.reservations().length, 1);
    }
  }

  // 12. KV write failure & stale KV null reads after settlement failure/unknown MUST NEVER allow second paid call,
  //     AND Worker abort after model call keeps D1 lock ('reserved') with reservation_id, blocking GET & POST!
  {
    // a) Pre-commit settlement D1 failure + KV write failure + KV stale null read:
    let failSettle = true;
    const hSettleFail = openHarness({
      jwksKeys: [keyA.jwk],
      d1Opts: {
        failResult: (_sql, _params, _phase) =>
          failSettle && typeof _sql === 'string' && /UPDATE ai_budget_ledger/i.test(_sql)
      }
    });
    const degradedKv = {
      get: async (k, type) => {
        if (k.startsWith('ai:reconcile:') || k.startsWith('lock:') || k.startsWith('ai:task:')) return null;
        return hSettleFail.env.QL_KV.get(k, type);
      },
      put: async (k, v, o) => {
        if (k.startsWith('ai:reconcile:') || k.startsWith('lock:') || k.startsWith('ai:task:')) {
          throw new Error('synthetic KV write failure');
        }
        return hSettleFail.env.QL_KV.put(k, v, o);
      },
      delete: async k => hSettleFail.env.QL_KV.delete(k)
    };
    const jwtSF = await tokenFor(keyA, hSettleFail.getNowSec());
    const rFail = await hSettleFail.ctx.worker.fetch(new Request('https://site.fixture/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtSF },
      body: JSON.stringify({ task: 'title', pmid: '111' })
    }), { ...hSettleFail.env, QL_KV: degradedKv });
    assert.equal(rFail.status, 503);
    assert.equal((await rFail.json()).error, 'budget_settlement_unknown');
    assert.equal(hSettleFail.stats.model, 1);
    const resRow = hSettleFail.d1Wrap.reservations()[0];
    assert.equal(resRow.status, 'settle_unknown');
    assert.equal(resRow.reconcile_pending, 1);
    assert.equal(resRow.task_key, 'tt:pmid:111');
    assert(typeof resRow.reservation_id === 'string' && resRow.reservation_id.length > 0);
    assert.equal(hSettleFail.stores.has('ai:reconcile:tt:pmid:111'), false, 'KV write failed as simulated');

    failSettle = false;
    const gAfter = await hSettleFail.ctx.worker.fetch(
      new Request('https://site.fixture/api/ai?task=title&k=pmid:111'),
      { ...hSettleFail.env, QL_KV: degradedKv }
    );
    const gAfterBody = await gAfter.json();
    assert.equal(gAfterBody.canGenerate, false);
    assert.equal(gAfterBody.reconcilePending, true);
    assert.equal(gAfterBody.reservationId, resRow.reservation_id);

    const pAfter = await hSettleFail.ctx.worker.fetch(new Request('https://site.fixture/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtSF },
      body: JSON.stringify({ task: 'title', pmid: '111' })
    }), { ...hSettleFail.env, QL_KV: degradedKv });
    assert.equal(pAfter.status, 409);
    assert.equal((await pAfter.json()).error, 'budget_reconcile_pending');
    assert.equal(hSettleFail.stats.model, 1, 'KV write failure + stale null must NOT permit second paid call');

    // b) Simulate Worker aborting AFTER model call (before settleAIBudget runs):
    //    D1 row stays status = 'reserved' with reservation_id and task_key;
    //    even after running lease expires or is cleared, GET returns canGenerate:false and POST returns 409!
    const hAbort = openHarness({ jwksKeys: [keyA.jwk] });
    const jwtAb = await tokenFor(keyA, hAbort.getNowSec());
    const abReq = new Request('https://site.fixture/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtAb },
      body: JSON.stringify({ task: 'translate', pmid: '111' })
    });
    assert.equal(await hAbort.ctx.gate(hAbort.env, abReq, 'tr:v2:pmid:111'), null);
    const abTaskEnv = { ...hAbort.env, AI_TASK_KEY: 'tr:v2:pmid:111' };
    const abRes = await hAbort.ctx.reserveAIBudget(abTaskEnv, { messages: [{ role: 'user', content: 'translate' }], max_tokens: 3000 });
    assert.equal(abRes.ok, true);
    // Simulate Worker crashing right after model call before settleAIBudget, and later lease expires / is released:
    hAbort.setNowMs(hAbort.ctx.Date.now() + 200000);
    hAbort.stores.delete('lock:tr:v2:pmid:111');
    hAbort.stores.delete('ai:task:tr:v2:pmid:111');
    const persistedAbortRow = hAbort.d1Wrap.reservation(abRes.reservationId);
    assert.equal(persistedAbortRow.status, 'reserved');
    assert.equal(persistedAbortRow.task_key, 'tr:v2:pmid:111');
    assert.equal(persistedAbortRow.reservation_id, abRes.reservationId);

    const gAbort = await hAbort.call('/api/ai?task=translate&k=pmid:111');
    assert.equal(gAbort.status, 200);
    assert.equal(gAbort.body.canGenerate, false);
    assert.equal(gAbort.body.reconcilePending, true);
    assert.equal(gAbort.body.reservationId, abRes.reservationId);

    const jwtAb2 = await tokenFor(keyA, hAbort.getNowSec());
    const pAbort = await hAbort.call('/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtAb2 },
      body: JSON.stringify({ task: 'translate', pmid: '111' })
    });
    assert.equal(pAbort.status, 409);
    assert.equal(pAbort.body.error, 'budget_reconcile_pending');
    assert.equal(pAbort.body.reservationId, abRes.reservationId);
    assert.equal(hAbort.stats.model, 0);

    // c) Reading D1 lock failure MUST fail closed on both GET (canGenerate:false) and POST (503 budget_unavailable)!
    let failD1LockRead = true;
    const hReadErr = openHarness({
      jwksKeys: [keyA.jwk],
      d1Opts: {
        throwQuery: sql => failD1LockRead && typeof sql === 'string' && /FROM ai_budget_reservations|FROM ai_task_locks/i.test(sql)
      }
    });
    const jwtRE = await tokenFor(keyA, hReadErr.getNowSec());
    for (const [getPath, postPath, postBody] of [
      ['/api/ql?k=pmid:111', '/api/ql', { pmid: '111' }],
      ['/api/ai?task=translate&k=pmid:111', '/api/ai', { task: 'translate', pmid: '111' }],
      ['/api/ai?task=title&k=pmid:111', '/api/ai', { task: 'title', pmid: '111' }],
      ['/api/ai?task=brief&mode=digest&keys=' + encodeURIComponent(JSON.stringify(['pmid:111', 'pmid:222'])), '/api/ai', { task: 'brief', mode: 'digest', items: [{ pmid: '111' }, { pmid: '222' }] }],
      ['/api/ai?task=study&k=pmid:111', '/api/ai', { task: 'study', pmid: '111' }],
      ['/api/ai?task=compare&keys=' + encodeURIComponent(JSON.stringify(['pmid:111', 'pmid:222'])), '/api/ai', { task: 'compare', items: [{ pmid: '111' }, { pmid: '222' }] }]
    ]) {
      const gFail = await hReadErr.call(getPath);
      assert.equal(gFail.status, 200);
      assert.equal(gFail.body.canGenerate, false, `D1 lock read failure on GET ${getPath} must fail closed`);
      const pFail = await hReadErr.call(postPath, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtRE },
        body: JSON.stringify(postBody)
      });
      assert.equal(pFail.status, 503, `D1 lock read failure on POST ${postPath} must return 503`);
      assert.equal(pFail.body.error, 'budget_unavailable');
    }
    assert.equal(hReadErr.stats.model, 0);

    // d) Pre-model metadata failure releases D1 in-flight lock without creating a reservation;
    //    pre-fetch MODEL_CALL_CAP rejection releases the D1 reservation cleanly as 'released'.
    const hMeta = openHarness({ jwksKeys: [keyA.jwk] });
    const jwtMeta = await tokenFor(keyA, hMeta.getNowSec());
    const metaFail = await hMeta.call('/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtMeta },
      body: JSON.stringify({ task: 'title', pmid: '999999' })
    });
    assert.equal(metaFail.status, 422);
    assert.equal(hMeta.d1Wrap.reservations().length, 0);
    assert.equal(hMeta.stats.model, 0);

    const capZeroRes = await hMeta.call('/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtMeta },
      body: JSON.stringify({ task: 'title', pmid: '111' })
    }, { MODEL_CALL_CAP: '0' });
    assert.equal(capZeroRes.status, 502);
    assert.equal(capZeroRes.body.detail, 'provider_budget');
    assert.equal(hMeta.stats.model, 0);
    assert.equal(hMeta.d1Wrap.reservations().length, 1);
    assert.equal(hMeta.d1Wrap.reservations()[0].status, 'released');
    assert.equal(hMeta.d1Wrap.reservations()[0].actual_cents, 0);
    assert.equal(hMeta.d1Wrap.row('day:2026-11-15').reserved_cents, 0);
    // Task key is unlocked after pre-fetch release!
    const afterCapRecover = await hMeta.call('/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtMeta },
      body: JSON.stringify({ task: 'title', pmid: '111' })
    });
    assert.equal(afterCapRecover.status, 200);
    assert.equal(hMeta.stats.model, 1);

    // e) DDL idempotency: executing d1/ai_budget.sql repeatedly must succeed without losing data or partial index.
    const ddl = fs.readFileSync(DDL_PATH, 'utf8');
    const hDdl = openHarness({ jwksKeys: [keyA.jwk] });
    hDdl.d1Wrap.db.exec(ddl);
    const rSeed = await hDdl.ctx.reserveAIBudget({ ...hDdl.env, AI_TASK_KEY: 'ql:pmid:111' }, { messages: [{ role: 'user', content: 'ddl' }], max_tokens: 50 });
    assert.equal(rSeed.ok, true);
    hDdl.d1Wrap.db.exec(ddl);
    hDdl.d1Wrap.db.exec(ddl);
    assert.equal(hDdl.d1Wrap.reservation(rSeed.reservationId).status, 'reserved');
    const rBlocked = await hDdl.ctx.reserveAIBudget({ ...hDdl.env, AI_TASK_KEY: 'ql:pmid:111' }, { messages: [{ role: 'user', content: 'ddl' }], max_tokens: 50 });
    assert.equal(rBlocked.ok, false);
    assert.equal(rBlocked.status, 409);
  }

  // 13. Committed-but-lost-receipt & unlock failure with markAIReconcilePending disabled (both settle & release):
  //     a) Settlement batch commits (settled, reconcile_pending=1) and loses receipt, while markAIReconcilePending,
  //        explicit unlock, and KV writes ALL fail -> first POST 503, GET canGenerate:false + reservationId,
  //        second same-key POST stays 409 budget_reconcile_pending, model calls stay 1.
  //     b) Direct settleAIBudget when batch commits but explicit unlock fails -> returns ok:false, settled:false,
  //        res.settled stays falsy, D1 keeps status='settled' & reconcile_pending=1 blocking same task_key.
  //     c) Pre-model zero-cost releaseAIBudget commits (released, reconcile_pending=1) and loses receipt / unlock fails
  //        with markAIReconcilePending & KV failing -> first POST 503, model=0, D1 stays released & reconcile_pending=1,
  //        second POST 409; manual D1 reconcile_pending=0 restores generation without touching ledger.
  {
    let dropSettleBatch = true;
    let failMarkOrUnlock = true;
    const hHardDrop = openHarness({
      jwksKeys: [keyA.jwk],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
      d1Opts: {
        failBatchUnknown: (_sql, stmts) =>
          dropSettleBatch && Array.isArray(stmts) && stmts.some(s => s && /UPDATE ai_budget_ledger/i.test(s._sql)),
        throwQuery: sql =>
          failMarkOrUnlock && typeof sql === 'string' && /UPDATE ai_budget_reservations\s+SET\s+(?:status\s*=\s*CASE|reconcile_pending\s*=\s*0)/i.test(sql)
      }
    });
    const noKvDegraded = {
      get: async (k, type) => {
        if (k.startsWith('ai:reconcile:') || k.startsWith('lock:') || k.startsWith('ai:task:')) return null;
        return hHardDrop.env.QL_KV.get(k, type);
      },
      put: async (k, v, o) => {
        if (k.startsWith('ai:reconcile:') || k.startsWith('lock:') || k.startsWith('ai:task:')) {
          throw new Error('synthetic KV write failure');
        }
        return hHardDrop.env.QL_KV.put(k, v, o);
      },
      delete: async k => hHardDrop.env.QL_KV.delete(k)
    };
    const jwtHD = await tokenFor(keyA, hHardDrop.getNowSec());
    const p1 = await hHardDrop.ctx.worker.fetch(new Request('https://site.fixture/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtHD },
      body: JSON.stringify({ task: 'title', pmid: '111' })
    }), { ...hHardDrop.env, QL_KV: noKvDegraded });
    assert.equal(p1.status, 503);
    const p1Body = await p1.json();
    assert.equal(p1Body.error, 'budget_settlement_unknown');
    assert.equal(p1Body.canGenerate, false);
    assert.equal(hHardDrop.stats.model, 1);

    const row1 = hHardDrop.d1Wrap.reservations()[0];
    assert(row1 && row1.reservation_id);
    assert.equal(row1.status, 'settled');
    assert.equal(row1.reconcile_pending, 1);
    assert.equal(p1Body.reservationId, row1.reservation_id);
    assert.equal(hHardDrop.d1Wrap.row('day:2026-11-15').reserved_cents, 0);
    assert(hHardDrop.d1Wrap.row('day:2026-11-15').spent_cents >= 1);

    dropSettleBatch = false;
    failMarkOrUnlock = false;
    const g1 = await hHardDrop.ctx.worker.fetch(
      new Request('https://site.fixture/api/ai?task=title&k=pmid:111'),
      { ...hHardDrop.env, QL_KV: noKvDegraded }
    );
    const g1Body = await g1.json();
    assert.equal(g1.status, 200);
    assert.equal(g1Body.canGenerate, false);
    assert.equal(g1Body.reconcilePending, true);
    assert.equal(g1Body.reservationId, row1.reservation_id);

    const p2 = await hHardDrop.ctx.worker.fetch(new Request('https://site.fixture/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtHD },
      body: JSON.stringify({ task: 'title', pmid: '111' })
    }), { ...hHardDrop.env, QL_KV: noKvDegraded });
    assert.equal(p2.status, 409);
    const p2Body = await p2.json();
    assert.equal(p2Body.error, 'budget_reconcile_pending');
    assert.equal(p2Body.reservationId, row1.reservation_id);
    assert.equal(hHardDrop.stats.model, 1, 'Committed-but-lost-receipt with failed mark+unlock must still block second paid call');
    assert.equal(hHardDrop.d1Wrap.reservations().length, 1);

    // b) Explicit unlock failure after batch() commit in settleAIBudget:
    const hUnlockFail = openHarness({ jwksKeys: [keyA.jwk] });
    const envUF = { ...hUnlockFail.env, AI_TASK_KEY: 'ql:pmid:111' };
    const resUF = await hUnlockFail.ctx.reserveAIBudget(envUF, { messages: [{ role: 'user', content: 'unlock fail' }], max_tokens: 100 });
    assert.equal(resUF.ok, true);
    hUnlockFail.d1Wrap.state.throwQuery = sql => typeof sql === 'string' && /SET\s+reconcile_pending\s*=\s*0/i.test(sql);
    const settleUF = await hUnlockFail.ctx.settleAIBudget(envUF, resUF, { prompt_tokens: 10, completion_tokens: 10 });
    hUnlockFail.d1Wrap.state.throwQuery = false;
    assert.equal(settleUF.ok, false);
    assert.equal(settleUF.settled, false);
    assert.equal(settleUF.error, 'budget_settlement_unknown');
    assert.equal(resUF.settled, false);
    assert.equal(hUnlockFail.d1Wrap.reservation(resUF.reservationId).status, 'settled');
    assert.equal(hUnlockFail.d1Wrap.reservation(resUF.reservationId).reconcile_pending, 1);
    const blockedAfterUF = await hUnlockFail.ctx.reserveAIBudget(envUF, { messages: [{ role: 'user', content: 'unlock fail' }], max_tokens: 100 });
    assert.equal(blockedAfterUF.ok, false);
    assert.equal(blockedAfterUF.status, 409);
    assert.equal(blockedAfterUF.error, 'budget_reconcile_pending');

    // c) Zero-cost releaseAIBudget commits (released, reconcile_pending=1) and loses receipt + mark/unlock fail:
    let dropReleaseBatch = true;
    let failReleaseMarkOrUnlock = true;
    const hRelDrop = openHarness({
      jwksKeys: [keyA.jwk],
      d1Opts: {
        failBatchUnknown: (_sql, stmts) =>
          dropReleaseBatch && Array.isArray(stmts) && stmts.some(s => s && /UPDATE ai_budget_ledger/i.test(s._sql)),
        throwQuery: sql =>
          failReleaseMarkOrUnlock && typeof sql === 'string' && /UPDATE ai_budget_reservations\s+SET\s+(?:status\s*=\s*CASE|reconcile_pending\s*=\s*0)/i.test(sql)
      }
    });
    const relNoKv = {
      get: async (k, type) => {
        if (k.startsWith('ai:reconcile:') || k.startsWith('lock:') || k.startsWith('ai:task:')) return null;
        return hRelDrop.env.QL_KV.get(k, type);
      },
      put: async (k, v, o) => {
        if (k.startsWith('ai:reconcile:') || k.startsWith('lock:') || k.startsWith('ai:task:')) {
          throw new Error('synthetic KV write failure');
        }
        return hRelDrop.env.QL_KV.put(k, v, o);
      },
      delete: async k => hRelDrop.env.QL_KV.delete(k)
    };
    const jwtRD = await tokenFor(keyA, hRelDrop.getNowSec());
    const relP1 = await hRelDrop.ctx.worker.fetch(new Request('https://site.fixture/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtRD },
      body: JSON.stringify({ task: 'title', pmid: '111' })
    }), { ...hRelDrop.env, QL_KV: relNoKv, MODEL_CALL_CAP: '0' });
    assert.equal(relP1.status, 503);
    const relP1Body = await relP1.json();
    assert.equal(relP1Body.error, 'budget_settlement_unknown');
    assert.equal(hRelDrop.stats.model, 0);
    const relRow = hRelDrop.d1Wrap.reservations()[0];
    assert.equal(relRow.status, 'released');
    assert.equal(relRow.actual_cents, 0);
    assert.equal(relRow.reconcile_pending, 1);
    assert.equal(hRelDrop.d1Wrap.row('day:2026-11-15').reserved_cents, 0);
    assert.equal(hRelDrop.d1Wrap.row('day:2026-11-15').spent_cents, 0);
    assert.equal(hRelDrop.d1Wrap.row('month:2026-11').reserved_cents, 0);
    assert.equal(hRelDrop.d1Wrap.row('month:2026-11').spent_cents, 0);

    dropReleaseBatch = false;
    failReleaseMarkOrUnlock = false;
    const relG1 = await hRelDrop.ctx.worker.fetch(
      new Request('https://site.fixture/api/ai?task=title&k=pmid:111'),
      { ...hRelDrop.env, QL_KV: relNoKv }
    );
    const relG1Body = await relG1.json();
    assert.equal(relG1Body.canGenerate, false);
    assert.equal(relG1Body.reconcilePending, true);
    assert.equal(relG1Body.reservationId, relRow.reservation_id);

    const relP2 = await hRelDrop.ctx.worker.fetch(new Request('https://site.fixture/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtRD },
      body: JSON.stringify({ task: 'title', pmid: '111' })
    }), { ...hRelDrop.env, QL_KV: relNoKv });
    assert.equal(relP2.status, 409);
    assert.equal((await relP2.json()).error, 'budget_reconcile_pending');
    assert.equal(hRelDrop.stats.model, 0);

    // Manual exit C: clear only reconcile_pending=0 for released row, without touching ledger.
    const clr = hRelDrop.d1Wrap.db.prepare("UPDATE ai_budget_reservations SET reconcile_pending = 0, updated_at = ? WHERE reservation_id = ? AND status = 'released' AND reconcile_pending = 1")
      .run(Date.now(), relRow.reservation_id);
    assert.equal(clr.changes, 1);
    const relP3 = await hRelDrop.ctx.worker.fetch(new Request('https://site.fixture/api/ai', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': jwtRD },
      body: JSON.stringify({ task: 'title', pmid: '111' })
    }), { ...hRelDrop.env, QL_KV: relNoKv });
    assert.equal(relP3.status, 200);
    assert.equal(hRelDrop.stats.model, 1);
  }

  // 14. Online settleAIBudget & releaseAIBudget atomic batch() guard counterexamples:
  //     Missing month window OR insufficient reserved_cents in either window MUST trigger CHECK constraint failure
  //     inside the batch transaction and roll back all changes (day ledger untouched, reservation stays reserved).
  {
    for (const op of ['settle', 'release']) {
      for (const anomaly of ['missing_month', 'insufficient_month_reserve', 'insufficient_day_reserve']) {
        const hAtom = openHarness({ jwksKeys: [keyA.jwk] });
        const envAtom = { ...hAtom.env, AI_TASK_KEY: `ql:pmid:atom-${op}-${anomaly}` };
        const resAtom = await hAtom.ctx.reserveAIBudget(envAtom, { messages: [{ role: 'user', content: 'atomic guard' }], max_tokens: 100 });
        assert.equal(resAtom.ok, true);

        if (anomaly === 'missing_month') {
          hAtom.d1Wrap.db.prepare('DELETE FROM ai_budget_ledger WHERE window_key = ?').run(resAtom.monthKey);
        } else if (anomaly === 'insufficient_month_reserve') {
          hAtom.d1Wrap.db.prepare('UPDATE ai_budget_ledger SET reserved_cents = reserved_cents - 1 WHERE window_key = ?').run(resAtom.monthKey);
        } else {
          hAtom.d1Wrap.db.prepare('UPDATE ai_budget_ledger SET reserved_cents = reserved_cents - 1 WHERE window_key = ?').run(resAtom.dayKey);
        }

        const dayBefore = hAtom.d1Wrap.row(resAtom.dayKey);
        const monthBefore = hAtom.d1Wrap.row(resAtom.monthKey);
        const rollbacksBefore = hAtom.d1Wrap.state.rollbacks;

        const out = op === 'settle'
          ? await hAtom.ctx.settleAIBudget(envAtom, resAtom, { prompt_tokens: 10, completion_tokens: 10 })
          : await hAtom.ctx.releaseAIBudget(envAtom, resAtom);

        assert.equal(out.ok, false, `${op}/${anomaly} must fail`);
        assert.equal(out.error, 'budget_settlement_unknown');
        assert(hAtom.d1Wrap.state.rollbacks > rollbacksBefore, `${op}/${anomaly} must roll back batch transaction`);

        assert.deepEqual(hAtom.d1Wrap.row(resAtom.dayKey), dayBefore, `${op}/${anomaly} day ledger must be completely unchanged`);
        assert.deepEqual(hAtom.d1Wrap.row(resAtom.monthKey), monthBefore, `${op}/${anomaly} month ledger must be completely unchanged`);
        const resAfter = hAtom.d1Wrap.reservation(resAtom.reservationId);
        assert.equal(resAfter.status, 'reserved', `${op}/${anomaly} reservation must stay reserved`);
        assert.equal(resAfter.reconcile_pending, 0, `${op}/${anomaly} reconcile_pending must stay 0`);
        assert.equal(resAfter.actual_cents, null, `${op}/${anomaly} actual_cents must stay null`);
      }
    }
  }

  // 15. Legacy b6cba81 schema migration counterexamples & documented data-preserving migration (fake & real SQLite):
  //     a) Executing d1/ai_budget.sql on empty OR populated legacy tables lacking task_key/reconcile_pending
  //        MUST fail with 'no such column: task_key' (including CREATE INDEX IF NOT EXISTS), never silently pass.
  //     b) Creating an index referencing missing indexed or WHERE predicate columns MUST fail with 'no such column'.
  //     c) Following docs/上线清单-AI权限与预算.md section 2 migration steps (reconcile old hanging reservations,
  //        rebuild tables preserving historical ledger amounts and reservation_ids, create partial unique index)
  //        succeeds on both fake and real SQLite, sqlite_master records the partial index predicate, and the
  //        migrated DB enforces atomic task_key exclusivity and budget CHECK invariants.
  {
    const legacyDdl = [
      'CREATE TABLE IF NOT EXISTS ai_budget_ledger (',
      '  window_key     TEXT PRIMARY KEY NOT NULL,',
      "  window_type    TEXT NOT NULL CHECK (window_type IN ('day', 'month')),",
      '  cap_cents      INTEGER NOT NULL,',
      '  spent_cents    INTEGER NOT NULL DEFAULT 0,',
      '  reserved_cents INTEGER NOT NULL DEFAULT 0,',
      '  updated_at     INTEGER NOT NULL',
      ') WITHOUT ROWID;',
      'CREATE TABLE IF NOT EXISTS ai_budget_reservations (',
      '  reservation_id TEXT PRIMARY KEY NOT NULL,',
      '  day_key        TEXT NOT NULL,',
      '  month_key      TEXT NOT NULL,',
      '  reserved_cents INTEGER NOT NULL CHECK (reserved_cents > 0),',
      '  actual_cents   INTEGER CHECK (actual_cents IS NULL OR (actual_cents >= 0 AND actual_cents <= reserved_cents)),',
      "  status         TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'released')),",
      '  created_at     INTEGER NOT NULL,',
      '  updated_at     INTEGER NOT NULL,',
      '  settled_at     INTEGER',
      ') WITHOUT ROWID;'
    ].join('\n');
    const currentDdl = fs.readFileSync(DDL_PATH, 'utf8');

    for (const withRows of [false, true]) {
      const legacyWrap = createD1Adapter(legacyDdl, { backend });
      if (withRows) {
        legacyWrap.db.exec(
          "INSERT INTO ai_budget_ledger (window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at) VALUES " +
          "('day:2026-11-15', 'day', 200, 10, 5, 1000), ('month:2026-11', 'month', 3000, 10, 5, 1000);"
        );
        legacyWrap.db.exec(
          "INSERT INTO ai_budget_reservations (reservation_id, day_key, month_key, reserved_cents, actual_cents, status, created_at, updated_at, settled_at) VALUES " +
          "('old-res-settled', 'day:2026-11-15', 'month:2026-11', 10, 10, 'settled', 900, 950, 950), " +
          "('old-res-hanging', 'day:2026-11-15', 'month:2026-11', 5, NULL, 'reserved', 1000, 1000, NULL);"
        );
      }
      assert.throws(
        () => legacyWrap.db.exec(currentDdl),
        /no such column:\s*task_key/i,
        `Legacy ${withRows ? 'populated' : 'empty'} table (${backend}) must reject new d1/ai_budget.sql`
      );
      assert.throws(
        () => legacyWrap.db.exec('CREATE INDEX IF NOT EXISTS idx_legacy_missing ON ai_budget_reservations (reconcile_pending);'),
        /no such column:\s*reconcile_pending/i,
        `Missing indexed column (${backend}) must fail even with IF NOT EXISTS`
      );
      assert.throws(
        () => legacyWrap.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_legacy_where_missing ON ai_budget_reservations (reservation_id) WHERE reservation_id IS NOT NULL OR missing_flag = 1;"),
        /no such column:\s*missing_flag/i,
        `Missing WHERE predicate column (${backend}) must fail even with OR short-circuit`
      );
    }

    // Populated legacy DB migrated per docs/上线清单-AI权限与预算.md section 2 (case C):
    const migWrap = createD1Adapter(legacyDdl, { backend });
    migWrap.db.exec(
      "INSERT INTO ai_budget_ledger (window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at) VALUES " +
      "('day:2026-11-15', 'day', 200, 10, 5, 1000), ('month:2026-11', 'month', 3000, 40, 5, 1000);"
    );
    migWrap.db.exec(
      "INSERT INTO ai_budget_reservations (reservation_id, day_key, month_key, reserved_cents, actual_cents, status, created_at, updated_at, settled_at) VALUES " +
      "('old-res-settled', 'day:2026-11-15', 'month:2026-11', 10, 10, 'settled', 900, 950, 950), " +
      "('old-res-hanging', 'day:2026-11-15', 'month:2026-11', 5, NULL, 'reserved', 1000, 1000, NULL);"
    );

    // Step C.2: reconcile old unkeyed hanging reservation before table rebuild.
    migWrap.db.exec([
      "UPDATE ai_budget_ledger SET reserved_cents = reserved_cents - 5, spent_cents = spent_cents + 3, updated_at = 1100 WHERE window_key = 'day:2026-11-15' AND reserved_cents >= 5;",
      "UPDATE ai_budget_ledger SET reserved_cents = reserved_cents - 5, spent_cents = spent_cents + 3, updated_at = 1100 WHERE window_key = 'month:2026-11' AND reserved_cents >= 5;",
      "UPDATE ai_budget_reservations SET status = 'settled', actual_cents = 3, updated_at = 1100, settled_at = 1100 WHERE reservation_id = 'old-res-hanging' AND status = 'reserved';"
    ].join('\n'));
    const pendingRow = migWrap.db.prepare("SELECT COUNT(*) AS pending_cnt FROM ai_budget_reservations WHERE status = 'reserved'").get();
    assert.equal(pendingRow.pending_cnt, 0);

    // Step C.3: rebuild ledger & reservations preserving historical amounts & reservation_ids, add ai_task_locks & partial unique index.
    migWrap.db.exec([
      'CREATE TABLE ai_budget_ledger_new (',
      '  window_key     TEXT PRIMARY KEY NOT NULL,',
      "  window_type    TEXT NOT NULL CHECK (window_type IN ('day', 'month')),",
      '  cap_cents      INTEGER NOT NULL,',
      '  spent_cents    INTEGER NOT NULL DEFAULT 0,',
      '  reserved_cents INTEGER NOT NULL DEFAULT 0,',
      '  updated_at     INTEGER NOT NULL,',
      '  anomaly_count  INTEGER NOT NULL DEFAULT 0 CHECK (anomaly_count >= 0),',
      '  CHECK (cap_cents >= 0 AND spent_cents >= 0 AND reserved_cents >= 0 AND spent_cents + reserved_cents <= cap_cents)',
      ') WITHOUT ROWID;',
      'INSERT INTO ai_budget_ledger_new (window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at, anomaly_count)',
      'SELECT window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at, 0 FROM ai_budget_ledger;',
      'DROP TABLE ai_budget_ledger;',
      'ALTER TABLE ai_budget_ledger_new RENAME TO ai_budget_ledger;',
      'CREATE INDEX IF NOT EXISTS ai_budget_ledger_type_updated ON ai_budget_ledger (window_type, updated_at);',
      'CREATE TABLE ai_budget_reservations_new (',
      '  reservation_id    TEXT PRIMARY KEY NOT NULL,',
      '  task_key          TEXT,',
      '  day_key           TEXT NOT NULL,',
      '  month_key         TEXT NOT NULL,',
      '  reserved_cents    INTEGER NOT NULL CHECK (reserved_cents > 0),',
      '  actual_cents      INTEGER CHECK (actual_cents IS NULL OR (actual_cents >= 0 AND actual_cents <= reserved_cents)),',
      "  status            TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'released', 'settle_unknown')),",
      '  reconcile_pending INTEGER NOT NULL DEFAULT 0 CHECK (reconcile_pending IN (0, 1)),',
      '  capped_excess     INTEGER NOT NULL DEFAULT 0 CHECK (capped_excess IN (0, 1)),',
      '  created_at        INTEGER NOT NULL,',
      '  updated_at        INTEGER NOT NULL,',
      '  settled_at        INTEGER',
      ') WITHOUT ROWID;',
      'INSERT INTO ai_budget_reservations_new (reservation_id, task_key, day_key, month_key, reserved_cents, actual_cents, status, reconcile_pending, capped_excess, created_at, updated_at, settled_at)',
      'SELECT reservation_id, NULL, day_key, month_key, reserved_cents, actual_cents, status, 0, 0, created_at, updated_at, settled_at FROM ai_budget_reservations;',
      'DROP TABLE ai_budget_reservations;',
      'ALTER TABLE ai_budget_reservations_new RENAME TO ai_budget_reservations;',
      'CREATE UNIQUE INDEX IF NOT EXISTS ai_budget_reservations_active_task_key ON ai_budget_reservations (task_key) WHERE task_key IS NOT NULL AND (status IN (\'reserved\', \'settle_unknown\') OR reconcile_pending = 1);',
      'CREATE INDEX IF NOT EXISTS ai_budget_reservations_status_created ON ai_budget_reservations (status, created_at);',
      'CREATE INDEX IF NOT EXISTS ai_budget_reservations_reconcile_created ON ai_budget_reservations (reconcile_pending, created_at);',
      'CREATE INDEX IF NOT EXISTS ai_budget_reservations_task_created ON ai_budget_reservations (task_key, created_at);',
      'CREATE INDEX IF NOT EXISTS ai_budget_reservations_day_status ON ai_budget_reservations (day_key, status);',
      'CREATE INDEX IF NOT EXISTS ai_budget_reservations_month_status ON ai_budget_reservations (month_key, status);',
      'CREATE TABLE IF NOT EXISTS ai_task_locks (',
      '  task_key   TEXT PRIMARY KEY NOT NULL,',
      '  owner      TEXT NOT NULL,',
      "  status     TEXT NOT NULL CHECK (status IN ('running')),",
      '  deadline   INTEGER NOT NULL,',
      '  created_at INTEGER NOT NULL,',
      '  updated_at INTEGER NOT NULL',
      ') WITHOUT ROWID;',
      'CREATE INDEX IF NOT EXISTS ai_task_locks_deadline ON ai_task_locks (deadline);'
    ].join('\n'));

    // Verify historical amounts & reservation_ids preserved:
    assert.equal(migWrap.row('day:2026-11-15').spent_cents, 13);
    assert.equal(migWrap.row('day:2026-11-15').reserved_cents, 0);
    assert.equal(migWrap.row('month:2026-11').spent_cents, 43);
    assert.equal(migWrap.row('month:2026-11').reserved_cents, 0);
    assert.equal(migWrap.reservation('old-res-settled').actual_cents, 10);
    assert.equal(migWrap.reservation('old-res-hanging').status, 'settled');
    assert.equal(migWrap.reservation('old-res-hanging').actual_cents, 3);

    // Verify sqlite_master contains partial unique index predicate:
    const masterRows = migWrap.db.prepare(
      "SELECT type, name, sql FROM sqlite_master WHERE (type='table' AND name IN ('ai_budget_ledger', 'ai_budget_reservations', 'ai_task_locks')) OR (type='index' AND name = 'ai_budget_reservations_active_task_key') ORDER BY type, name"
    ).all();
    assert.equal(masterRows.length, 4);
    const idxMaster = masterRows.find(r => r.type === 'index' && r.name === 'ai_budget_reservations_active_task_key');
    assert(idxMaster && idxMaster.sql, 'sqlite_master must contain index sql');
    assert(/WHERE\s+task_key\s+IS\s+NOT\s+NULL\s+AND\s*\(\s*status\s+IN\s*\(\s*'reserved'\s*,\s*'settle_unknown'\s*\)\s+OR\s+reconcile_pending\s*=\s*1\s*\)/i.test(idxMaster.sql));

    // Verify migrated DB enforces CHECK invariant and active partial unique index via reserveAIBudget/settleAIBudget:
    assert.throws(
      () => migWrap.db.exec("UPDATE ai_budget_ledger SET reserved_cents = 500 WHERE window_key = 'day:2026-11-15';"),
      /CHECK constraint failed/i
    );
    const hMig = openHarness({ jwksKeys: [keyA.jwk] });
    const migEnv = { ...hMig.env, AI_BUDGET_DB: migWrap.d1, AI_TASK_KEY: 'ql:pmid:migrated-1' };
    const rMig1 = await hMig.ctx.reserveAIBudget(migEnv, { messages: [{ role: 'user', content: 'mig' }], max_tokens: 50 });
    assert.equal(rMig1.ok, true);
    const rMigDup = await hMig.ctx.reserveAIBudget(migEnv, { messages: [{ role: 'user', content: 'mig' }], max_tokens: 50 });
    assert.equal(rMigDup.ok, false);
    assert.equal(rMigDup.status, 409);
    const sMig1 = await hMig.ctx.settleAIBudget(migEnv, rMig1, { prompt_tokens: 10, completion_tokens: 10 });
    assert.equal(sMig1.ok, true);
    const rMig2 = await hMig.ctx.reserveAIBudget(migEnv, { messages: [{ role: 'user', content: 'mig' }], max_tokens: 50 });
    assert.equal(rMig2.ok, true);
  }

  console.log(`AI Access & D1 budget red-team suite (${backend}) passed.`);
}

async function runFrontendReconcileTests() {
  const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const fn = name => {
    const m = appSrc.match(new RegExp('  function ' + name + '\\([^]*?\\n  }'));
    if (!m) throw new Error('Missing app helper: ' + name);
    return m[0];
  };
  const cs = name => {
    const m = appSrc.match(new RegExp('  const ' + name + ' =[^]*?;'));
    if (!m) throw new Error('Missing app constant: ' + name);
    return m[0];
  };
  const studyStart = appSrc.indexOf('  // ---- Public-abstract study services:');
  const studyEnd = appSrc.indexOf('  // ---- End public-abstract study services.');
  const briefStart = appSrc.indexOf('  function briefItems(');
  const briefEnd = studyStart;
  const readerBoxMatch = appSrc.match(/      const aiBox = \(!ql && !draft\) \? \(\(\) => \{[^]*?\}\)\(\) : '';/);
  if (!readerBoxMatch) throw new Error('Missing aiBox renderer in app.js');

  const paperA = { id: 'p-a', pmid: '1001', doi: '10.1000/a', title: 'Alpha Study', summary: 'Public abstract text' };
  const paperB = { id: 'p-b', pmid: '1002', doi: '10.1000/b', title: 'Beta Study', summary: 'Public abstract text B' };
  const state = { huddle: ['p-a', 'p-b'], huddleCompare: ['p-a', 'p-b'], activeDrawerPaper: paperA, mode: 'candidates', search: '' };
  let replyFn = () => Promise.resolve({ json: async () => ({ ok: true, found: false, canGenerate: true }) });
  const calls = [];
  const drawerBodyEl = {
    innerHTML: '',
    dataset: {},
    scrollTop: 0,
    querySelector: sel => (sel === '[data-drawer-region="fulltext"]' ? { appendChild: () => {} } : null),
    querySelectorAll: () => []
  };
  const drawerEl = {
    classList: { contains: () => false, add: () => {}, remove: () => {} },
    setAttribute: () => {},
    contains: () => false
  };
  const ftEl = { querySelector: () => null, remove: () => {}, appendChild: () => {} };
  const noopEl = {
    prepend: () => {},
    after: () => {},
    classList: { toggle: () => {}, add: () => {}, remove: () => {} },
    setAttribute: () => {},
    appendChild: () => {}
  };
  const c = vm.createContext({
    DEFERRED: false, partsReady: () => true, partsPending: () => false, PART_STATE: {},
    AbortController, URL, Date, console, Set, Map, JSON, Promise, setTimeout, clearTimeout,
    document: { activeElement: null, body: { classList: { add: () => {}, remove: () => {} } } },
    state, allPapersMap: new Map([['p-a', paperA], ['p-b', paperB]]),
    huddlePaper: id => ({ 'p-a': paperA, 'p-b': paperB })[id] || null,
    $: sel => ({ '#readerDrawer': drawerEl, '#drawerBody': drawerBodyEl, '#drawerFulltext': ftEl }[sel] || noopEl),
    showToast: () => {}, openHuddleModal: () => {}, forgetPaper: () => {},
    hydratePreGenerated: () => {}, getPublisherClass: () => '', getDesignClass: () => '',
    cardJournalName: p => p.journal || '', dateLabel: () => '', officialArticleUrl: () => '',
    designBadgeHtml: () => '', authorAffilHtml: () => '', cardTakeaway: () => '',
    prioritizedDesign: () => '', publicationStatusHtml: () => '', abstractMayBeIncomplete: () => false,
    fulltextStatusHtml: () => '', huddleStarSvg: () => '', pdfDownloadUrl: () => '',
    resetDlForm: () => {}, pushOverlay: () => {}, refreshReadingContent: () => {},
    trCheck: () => {}, studyCheck: () => {}, fetchPublicAbstract: async () => null, openBodyOnly: () => {},
    preGeneratedOf: () => null, quicklookOf: () => null, qlKey: p => p.doi, contentDate: x => x,
    safeSourceUrl: () => '', journalMetricBadge: () => '', journalMetricDetails: () => '', journalMetricText: () => '',
    hasAbstract: p => !!(p && p.summary),
    esc: s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    fetch: (url, options) => { calls.push({ url, options }); return replyFn(url, options); }
  });
  const exactDoiFn = appSrc.match(/  function exactDoi\([^]*?\n  }/)[0];
  const code = [
    exactDoiFn,
    'let AI_AVAIL = true, lastFocus = null, drawerRegionHtml = {};',
    'const LIVE_TR = {}, LIVE_QL = {}, BRIEFS = {};',
    'const trKeyOf = p => p.pmid ? "pmid:" + p.pmid : "doi:" + p.doi;',
    ...['aiRequest', 'aiTaskStatus', 'aiWaitingMessage', 'aiReconcileBlocked', 'aiLookupRecord', 'aiGenerationBlocked', 'aiPostRecord', 'aiRun', 'aiUnconfirmed', 'paperTask', 'recordTask', 'rerenderReader', 'aiApiCheck', 'validTranslation', 'aiTitle', 'aiTitleCheck', 'aiErrorMessage', 'aiInterpret'].map(fn),
    cs('AI_ERR'), cs('AI_MODEL_ERR'),
    appSrc.slice(briefStart, briefEnd),
    appSrc.slice(studyStart, studyEnd),
    fn('openReaderDrawer'),
    fn('renderDrawerRegions'),
    'function renderAiBoxForTest(paper) { const ql = null, draft = null, readerQlPending = false, readerQlFailed = false;\n' + readerBoxMatch[0] + '\nreturn aiBox;\n}',
    'Object.assign(globalThis, { STUDY_RESULTS, COMPARE_RESULTS, BRIEFS, LIVE_TR, LIVE_QL, renderAiBoxForTest, openReaderDrawer });',
    'globalThis.getAiAvail = () => AI_AVAIL; globalThis.setAiAvail = v => { AI_AVAIL = v; };'
  ].join('\n');
  vm.runInContext(code, c);

  const flush = () => new Promise(r => setImmediate(r));
  const jsonReply = j => Promise.resolve({ json: async () => j });
  const reset = () => {
    calls.length = 0;
    c.setAiAvail(true);
    drawerBodyEl.innerHTML = '';
    drawerBodyEl.dataset = {};
    state.activeDrawerPaper = paperA;
    for (const cache of [c.STUDY_RESULTS, c.COMPARE_RESULTS, c.BRIEFS]) {
      for (const k of Object.keys(cache)) delete cache[k];
    }
    for (const p of [paperA, paperB]) {
      delete p.titleZh;
      for (const k of Object.keys(p)) if (k.startsWith('_')) delete p[k];
    }
  };
  const assertNoRegenerateControls = (html, ctxLabel) => {
    assert(!/<button[^>]*>[^<]*(?:重试|生成|提取|只翻译标题)/.test(html), `${ctxLabel} must not render retry/generate button: ${html}`);
  };

  for (const errCode of ['budget_settlement_unknown', 'budget_reconcile_pending']) {
    const expectedText = errCode === 'budget_settlement_unknown' ? '预算结算状态尚未确认' : '计费结果待核对';
    const postPayload = { ok: false, error: errCode, canGenerate: false, reconcilePending: true, reason: '本次生成的计费结果待核对，暂不能重新生成；已有缓存仍可正常阅读。' };
    const getPayloads = [
      { ok: true, found: false, canGenerate: false, reconcilePending: true, reason: '本次生成的计费结果待核对，暂不能重新生成；已有缓存仍可正常阅读。', taskStatus: 'failed', task: { status: 'failed', error: errCode } },
      // Even if a synthetic GET payload omitted canGenerate:false, frontend must still block when reconcilePending or task.error indicates reconcile lock!
      { ok: true, found: false, canGenerate: true, reconcilePending: errCode === 'budget_reconcile_pending', taskStatus: 'failed', task: { status: 'failed', error: errCode } }
    ];

    // 1) aiLookupRecord (study & compare) + studyBoxHtml / compareBoxHtml
    for (const gp of getPayloads) {
      reset();
      const lStudy = c.aiLookupRecord(gp, null, 'study', null);
      assert.equal(lStudy.state, 'error');
      assert.equal(lStudy.canGenerate, false);
      assert(lStudy.msg.includes(expectedText), `aiLookupRecord message for ${errCode}`);
      c.STUDY_RESULTS['pmid:1001'] = lStudy;
      const sHtml = c.renderAiBoxForTest(paperA);
      void sHtml;
      const stHtml = c.studyBoxHtml(paperA);
      assert(stHtml.includes(expectedText));
      assert(!stHtml.includes('data-action="ai-study"'));
      assertNoRegenerateControls(stHtml, `study GET ${errCode}`);

      c.COMPARE_RESULTS[c.compareKey([paperA, paperB])] = c.aiLookupRecord(gp, null, 'compare', null);
      const cmpHtml = c.compareBoxHtml([paperA, paperB]);
      assert(cmpHtml.includes(expectedText));
      assert(!cmpHtml.includes('data-action="ai-compare"'));
      assertNoRegenerateControls(cmpHtml, `compare GET ${errCode}`);
      assert.equal(c.getAiAvail(), true, 'GET reconcile lock must not turn off global AI_AVAIL');
    }

    // 2) POST -> study / compare / brief / quicklook / title
    reset();
    c.STUDY_RESULTS['pmid:1001'] = { state: 'ready', canGenerate: true };
    replyFn = () => jsonReply(postPayload);
    c.aiStudy(paperA); await flush();
    assert.equal(c.STUDY_RESULTS['pmid:1001'].canGenerate, false);
    assert(c.studyBoxHtml(paperA).includes(expectedText));
    assertNoRegenerateControls(c.studyBoxHtml(paperA), `study POST ${errCode}`);
    assert.equal(c.getAiAvail(), true, 'Study POST reconcile lock must not disable global AI_AVAIL');
    // Unrelated paperB can still render study CTA when ready
    c.STUDY_RESULTS['pmid:1002'] = { state: 'ready', canGenerate: true };
    assert(c.studyBoxHtml(paperB).includes('data-action="ai-study"'), 'Unrelated paper still allows generation');

    reset();
    const cmpKey = c.compareKey([paperA, paperB]);
    c.COMPARE_RESULTS[cmpKey] = { state: 'ready', canGenerate: true };
    replyFn = () => jsonReply(postPayload);
    c.aiCompare(); await flush();
    assert.equal(c.COMPARE_RESULTS[cmpKey].canGenerate, false);
    assert(c.compareBoxHtml([paperA, paperB]).includes(expectedText));
    assertNoRegenerateControls(c.compareBoxHtml([paperA, paperB]), `compare POST ${errCode}`);
    assert.equal(c.getAiAvail(), true);

    for (const mode of ['digest', 'huddle']) {
      reset();
      replyFn = () => jsonReply(postPayload);
      c.aiBrief(mode, [paperA, paperB], () => {}); await flush();
      const bHtml = c.briefHtml(mode, [paperA, paperB]);
      assert(bHtml.includes(expectedText));
      assert(!bHtml.includes('data-action="ai-brief"'));
      assertNoRegenerateControls(bHtml, `brief(${mode}) POST ${errCode}`);
      assert.equal(c.getAiAvail(), true);

      for (const gp of getPayloads) {
        reset();
        replyFn = () => jsonReply(gp);
        c.briefLookup(mode, [paperA, paperB], () => {}); await flush();
        const bGetHtml = c.briefHtml(mode, [paperA, paperB]);
        assert(bGetHtml.includes(expectedText));
        assert(!bGetHtml.includes('data-action="ai-brief"'));
        assertNoRegenerateControls(bGetHtml, `brief(${mode}) GET ${errCode}`);
        assert.equal(c.getAiAvail(), true);
      }
    }

    // 3) Quicklook: aiApiCheck (GET) + aiInterpret (POST) + aiBox render
    reset();
    paperA._aiState = 'none';
    replyFn = () => jsonReply(postPayload);
    c.aiInterpret(paperA); await flush();
    assert.equal(paperA._aiState, 'off');
    assert(paperA._aiMsg.includes(expectedText));
    const qlPostHtml = c.renderAiBoxForTest(paperA);
    assert(qlPostHtml.includes(expectedText));
    assert(!qlPostHtml.includes('data-action="ai-interpret"'));
    assertNoRegenerateControls(qlPostHtml, `quicklook POST ${errCode}`);
    assert.equal(c.getAiAvail(), true);
    paperB._aiState = 'none';
    assert(c.renderAiBoxForTest(paperB).includes('data-action="ai-interpret"'), 'Unrelated paper quicklook remains available');

    for (const gp of getPayloads) {
      reset();
      replyFn = () => jsonReply(gp);
      c.aiApiCheck(paperA, true); await flush();
      assert.equal(paperA._aiState, 'off');
      assert(paperA._aiMsg.includes(expectedText));
      const qlGetHtml = c.renderAiBoxForTest(paperA);
      assert(qlGetHtml.includes(expectedText));
      assert(!qlGetHtml.includes('data-action="ai-interpret"'));
      assertNoRegenerateControls(qlGetHtml, `quicklook GET ${errCode}`);
      assert.equal(c.getAiAvail(), true);
    }

    // 4) Title: aiTitleCheck (GET) + aiTitle (POST) + actual 06-reader.js noabs branch render
    reset();
    paperA._aiState = 'noabs';
    replyFn = () => jsonReply(postPayload);
    c.aiTitle(paperA); await flush();
    assert.equal(paperA._ttState, 'off');
    assert(paperA._ttMsg.includes(expectedText));
    const ttPostHtml = c.renderAiBoxForTest(paperA);
    assert(ttPostHtml.includes(expectedText));
    assert(!ttPostHtml.includes('data-action="ai-title"'));
    assertNoRegenerateControls(ttPostHtml, `title POST ${errCode}`);
    assert.equal(c.getAiAvail(), true);

    for (const gp of getPayloads) {
      reset();
      paperA._aiState = 'noabs';
      replyFn = () => jsonReply(gp);
      c.aiTitleCheck(paperA); await flush();
      assert.equal(paperA._ttState, 'off');
      assert(paperA._ttMsg.includes(expectedText));
      const ttGetHtml = c.renderAiBoxForTest(paperA);
      assert(ttGetHtml.includes(expectedText));
      assert(!ttGetHtml.includes('data-action="ai-title"'));
      assertNoRegenerateControls(ttGetHtml, `title GET ${errCode}`);
      assert.equal(c.getAiAvail(), true);
    }
  }

  // 5) Reader drawer "只翻译标题" pre-GET gate using actual openReaderDrawer & 06-reader.js aiBox branch:
  //    a) Uninitialized _ttState before GET resolves must NOT render paid ai-title button,
  //       and must trigger a single GET /api/ai?task=title;
  //    b) GET returning reconcile lock keeps button hidden and renders read-only message;
  //    c) GET returning canGenerate:false keeps button hidden and renders read-only message;
  //    d) GET returning canGenerate:true & no titleZh transitions to _ttState='ready' and renders ai-title button;
  //    e) GET returning cached title_zh populates paper.titleZh and hides ai-title button.
  {
    const aiRegionHtml = () => {
      const m = drawerBodyEl.innerHTML.match(/<div class="drawer-region" data-drawer-region="ai">([\s\S]*?)<\/div><div class="drawer-region"/);
      assert(m, 'Drawer must render ai region: ' + drawerBodyEl.innerHTML);
      return m[1];
    };
    reset();
    paperA._aiState = 'noabs';
    paperA._aiChecked = 1;
    let resolveTitleGet;
    replyFn = url => url.includes('task=title')
      ? new Promise(resolve => { resolveTitleGet = resolve; })
      : jsonReply({ ok: true, found: false, canGenerate: true, taskStatus: 'idle' });
    c.openReaderDrawer(paperA);
    const titleCalls = () => calls.filter(r => r.url.includes('task=title'));
    assert.equal(titleCalls().length, 1, 'Opening noabs drawer must trigger title GET once');
    assert.equal(titleCalls()[0].url, '/api/ai?task=title&k=pmid%3A1001');
    assert.equal(titleCalls()[0].options.method, undefined);
    assert(calls.every(r => !r.options?.method), 'Opening drawer must only issue GET requests');
    assert(aiRegionHtml().includes('正在检查已有标题译文'), 'Before GET resolves, drawer shows checking status');
    assert(!aiRegionHtml().includes('data-action="ai-title"'), 'Before GET resolves, must not render ai-title');
    assertNoRegenerateControls(aiRegionHtml(), 'noabs pre-GET drawer');

    // Re-rendering while checking must not trigger a duplicate GET or expose ai-title.
    c.openReaderDrawer(paperA);
    assert.equal(titleCalls().length, 1);
    assertNoRegenerateControls(aiRegionHtml(), 'noabs checking drawer');

    resolveTitleGet({ json: async () => ({
      ok: true, found: false, canGenerate: false, reconcilePending: true,
      reason: '本次生成的计费结果待核对，暂不能重新生成；已有缓存仍可正常阅读。',
      taskStatus: 'failed', task: { status: 'failed', error: 'budget_reconcile_pending' }
    }) });
    await flush();
    assert.equal(paperA._ttState, 'off');
    assert(aiRegionHtml().includes('计费结果待核对'));
    assert(!aiRegionHtml().includes('data-action="ai-title"'));
    assertNoRegenerateControls(aiRegionHtml(), 'noabs GET reconcile lock');

    reset();
    paperA._aiState = 'noabs';
    paperA._aiChecked = 1;
    replyFn = () => jsonReply({ ok: true, found: false, canGenerate: false, taskStatus: 'idle' });
    c.openReaderDrawer(paperA);
    await flush();
    assert.equal(paperA._ttState, 'off');
    assert(aiRegionHtml().includes('当前暂不可生成标题译文'));
    assert(!aiRegionHtml().includes('data-action="ai-title"'));
    assertNoRegenerateControls(aiRegionHtml(), 'noabs GET canGenerate:false');

    reset();
    paperA._aiState = 'noabs';
    paperA._aiChecked = 1;
    let resolveReadyGet;
    replyFn = url => url.includes('task=title')
      ? new Promise(resolve => { resolveReadyGet = resolve; })
      : jsonReply({ ok: true, found: false, canGenerate: true, taskStatus: 'idle' });
    c.openReaderDrawer(paperA);
    assert(!aiRegionHtml().includes('data-action="ai-title"'), 'Still hidden before ready GET resolves');
    assertNoRegenerateControls(aiRegionHtml(), 'noabs before ready GET');
    resolveReadyGet({ json: async () => ({ ok: true, found: false, canGenerate: true, taskStatus: 'idle' }) });
    await flush();
    assert.equal(paperA._ttState, 'ready');
    assert.equal(paperA._ttMsg, '');
    assert(aiRegionHtml().includes('data-action="ai-title"'), 'Renders ai-title only after GET confirms canGenerate:true');
    assert(aiRegionHtml().includes('只翻译标题'));

    reset();
    paperA._aiState = 'noabs';
    paperA._aiChecked = 1;
    replyFn = () => jsonReply({ ok: true, found: true, tt: { title_zh: '已有中文标题' }, taskStatus: 'completed', canGenerate: true });
    c.openReaderDrawer(paperA);
    await flush();
    assert.equal(paperA.titleZh, '已有中文标题');
    assert(drawerBodyEl.innerHTML.includes('已有中文标题'));
    assert(!aiRegionHtml().includes('data-action="ai-title"'));
    assertNoRegenerateControls(aiRegionHtml(), 'noabs GET found title_zh');
  }
  console.log('Frontend reconcile lock rendering & state suite passed.');
}

async function runSuite() {
  const backends = ['fake'];
  if (DatabaseSync) backends.push('sqlite');
  for (const backend of backends) {
    await runBackend(backend);
  }
  await runFrontendReconcileTests();
  return { backends };
}

module.exports = {
  runSuite,
  runBackend,
  createFakeD1,
  createRealSqliteD1,
  createD1Adapter,
  createHarness,
  hasNodeSqlite: () => !!DatabaseSync
};

if (require.main === module) {
  runSuite().catch(err => { console.error(err); process.exitCode = 1; });
}
