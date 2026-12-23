// ==== edge/src/07g-kb-gate.js · 知识库 (/kb): password gate, abuse limits, private R2 object ====
// The handbook (a ~60 MB single-file HTML) is NOT in this public repo and NOT in public/. It lives in a private R2 bucket
// bound as KB_STORE (object key KB_OBJECT_KEY, default 'kb/manual.html'). Everything below runs on the server:
//   bot filter -> IP ban -> IP rate -> session check (signed cookie + revocation) -> session rate -> login (lockout, optional Turnstile) -> stream.
// Secrets: KB_PASSWORD (required); KB_COOKIE_SECRET (optional signing key, defaults to KB_PASSWORD); TURNSTILE_SECRET_KEY (optional).
// Variables (all optional): TURNSTILE_SITE_KEY, KB_OBJECT_KEY, KB_ANTI_COPY ('off' disables), KB_BLOCK_ASNS ('off' or a comma list),
//   KB_RATE_IP_PER_MIN, KB_RATE_SESSION_PER_MIN, KB_BAN_SECONDS, KB_LOGIN_MAX_FAILS, KB_LOGIN_LOCK_SECONDS.
// Counters and bans live in the isolate's memory and, when QL_KV is bound, in short-TTL 'kb:' keys (hashed IP / session id only).
const KB_PATH = '/kb';
const KB_COOKIE = 'kb_session';
const KB_SESSION_SECONDS = 7 * 24 * 3600;
const KB_DEFAULT_KEY = 'kb/manual.html';
const KB_MAX_PASSWORD_CHARS = 200;
const KB_DEFAULTS = { ratePerIp: 30, ratePerSession: 20, banSeconds: 3600, loginMaxFails: 5, loginLockSeconds: 1800 };
// Hosting/cloud networks that scrapers rent (AWS, Google Cloud, Azure, DigitalOcean, OVH, Hetzner, Linode, Vultr, Alibaba, Tencent).
// Override with KB_BLOCK_ASNS="1,2,3" or turn off with KB_BLOCK_ASNS=off if a legitimate reader sits behind such a network.
const KB_DEFAULT_BLOCK_ASNS = [16509, 14618, 396982, 8075, 14061, 16276, 24940, 63949, 20473, 37963, 45102, 45090, 132203];
const KB_BOT_UA = /headless|curl|wget|python|aiohttp|httpx|requests|scrapy|go-http|okhttp|libwww|java\/|node-fetch|undici|axios|phantom|selenium|puppeteer|playwright|httrack|postman|insomnia|powershell|ruby|perl|php\/|googlebot|bingbot|baiduspider|yandex|duckduck|ahrefs|semrush|mj12|bytespider|gptbot|claudebot|ccbot|amazonbot|applebot|facebookexternalhit|\bbot\b|bot\/|bot;|crawl|spider|slurp|scraper/i;
const KB_HEADERS = {
  'cache-control': 'private, no-store',
  'x-robots-tag': 'noindex, nofollow, noarchive',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': "frame-ancestors 'none'",
  'referrer-policy': 'no-referrer'
};
const KB_ANTI_COPY = '<style>html,body{-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}input,textarea,[contenteditable="true"]{-webkit-user-select:text;user-select:text}@media print{html{display:none!important}}</style>'
  + '<script>(function(){var ed=function(t){return !!(t&&t.closest&&t.closest(\'input,textarea,[contenteditable="true"]\'))};'
  + '["contextmenu","copy","cut","dragstart","selectstart"].forEach(function(n){document.addEventListener(n,function(e){if(!ed(e.target))e.preventDefault()},true)});'
  + 'document.addEventListener("keydown",function(e){var k=String(e.key||"").toLowerCase();var m=e.ctrlKey||e.metaKey;'
  + 'if(k==="f12"||(m&&(k==="s"||k==="p"||k==="u"))||(m&&(k==="c"||k==="a"||k==="x")&&!ed(e.target)))e.preventDefault()},true)})();</script>';

const kbMemory = { rates: new Map(), values: new Map() };

function kbNumber(env, name, fallback) {
  const n = Math.floor(Number(env[name]));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function kbConfig(env) {
  return {
    ratePerIp: kbNumber(env, 'KB_RATE_IP_PER_MIN', KB_DEFAULTS.ratePerIp),
    ratePerSession: kbNumber(env, 'KB_RATE_SESSION_PER_MIN', KB_DEFAULTS.ratePerSession),
    banSeconds: kbNumber(env, 'KB_BAN_SECONDS', KB_DEFAULTS.banSeconds),
    loginMaxFails: kbNumber(env, 'KB_LOGIN_MAX_FAILS', KB_DEFAULTS.loginMaxFails),
    loginLockSeconds: kbNumber(env, 'KB_LOGIN_LOCK_SECONDS', KB_DEFAULTS.loginLockSeconds)
  };
}

function kbLog(event, fields) {
  // One JSON line per event so Workers Logs can be filtered by `kb`; never contains the password or cookie values.
  try { console.log(JSON.stringify({ kb: event, ...fields })); } catch (e) { /* logging must never break the request */ }
}

function kbHex(buffer) {
  return [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function kbHmac(secret, message) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return kbHex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)));
}

function kbSame(a, b) {
  a = String(a); b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

async function kbPasswordOk(env, input) {
  // Compare fixed-length HMACs so the comparison time does not depend on where the strings differ.
  const salt = 'xinzhi-kb-password';
  return kbSame(await kbHmac(salt, String(input)), await kbHmac(salt, String(env.KB_PASSWORD)));
}

function kbSigningSecret(env) {
  return String(env.KB_COOKIE_SECRET || env.KB_PASSWORD);
}

// ---- short-lived state: memory first (instant, per isolate), mirrored to QL_KV 'kb:' keys when bound (global, ~60 s to propagate) ----
async function kbGet(env, key) {
  const hit = kbMemory.values.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  if (hit) kbMemory.values.delete(key);
  if (env.QL_KV && typeof env.QL_KV.get === 'function') {
    try { return await env.QL_KV.get(key); } catch (e) { return null; }
  }
  return null;
}

async function kbPut(env, key, value, ttlSeconds) {
  if (kbMemory.values.size > 5000) for (const [k, v] of kbMemory.values) if (v.expires <= Date.now()) kbMemory.values.delete(k);
  kbMemory.values.set(key, { value: String(value), expires: Date.now() + ttlSeconds * 1000 });
  if (env.QL_KV && typeof env.QL_KV.put === 'function') {
    try { await env.QL_KV.put(key, String(value), { expirationTtl: Math.max(60, Math.ceil(ttlSeconds)) }); } catch (e) { /* memory copy still applies */ }
  }
}

// Fixed one-minute window counter per isolate. Best effort: a client spread over many isolates is only caught by the KV-backed bans
// plus the optional Cloudflare WAF rate-limit rule.
function kbCount(key, now) {
  if (kbMemory.rates.size > 5000) for (const [k, v] of kbMemory.rates) if (now - v.start >= 60000) kbMemory.rates.delete(k);
  let entry = kbMemory.rates.get(key);
  if (!entry || now - entry.start >= 60000) { entry = { start: now, count: 0 }; kbMemory.rates.set(key, entry); }
  entry.count++;
  return entry.count;
}

// ---- identity of the caller ----
function kbClientIp(request) {
  return String(request.headers.get('cf-connecting-ip') || 'unknown').slice(0, 64);
}

function kbBlockedAsns(env) {
  const raw = String(env.KB_BLOCK_ASNS === undefined ? '' : env.KB_BLOCK_ASNS).trim().toLowerCase();
  if (raw === 'off' || raw === 'none') return [];
  if (!raw) return KB_DEFAULT_BLOCK_ASNS;
  return raw.split(',').map(x => Number(x.trim())).filter(Number.isFinite);
}

// Returns a short reason when the request looks automated, '' otherwise. Uses only signals available on the free Cloudflare plan
// (User-Agent, headers browsers always send, request.cf.asn); cf.botManagement is honoured if the account ever has it.
function kbBotReason(request, env) {
  const ua = String(request.headers.get('user-agent') || '');
  if (!ua.trim()) return 'no_user_agent';
  if (KB_BOT_UA.test(ua)) return 'automation_user_agent';
  if (!request.headers.get('accept-language')) return 'no_accept_language';
  const cf = request.cf || {};
  if (cf.asn !== undefined && kbBlockedAsns(env).includes(Number(cf.asn))) return 'datacenter_asn';
  const bm = cf.botManagement;
  if (bm && (bm.verifiedBot === true || (Number.isFinite(bm.score) && bm.score < 30))) return 'cloudflare_bot_score';
  return '';
}

function kbDescribe(request, ipHash) {
  const cf = request.cf || {};
  return {
    ip: kbClientIp(request), ipHash, asn: cf.asn, country: cf.country || request.headers.get('cf-ipcountry') || undefined,
    ua: String(request.headers.get('user-agent') || '').slice(0, 120), path: new URL(request.url).pathname, method: request.method
  };
}

// ---- session cookie: exp.sid.signature (HttpOnly, Secure, SameSite=Strict); the sid lets us revoke one session ----
async function kbMakeToken(env, nowSeconds) {
  const expires = String(nowSeconds + KB_SESSION_SECONDS);
  const sid = kbHex(crypto.getRandomValues(new Uint8Array(16)));
  return { sid, token: expires + '.' + sid + '.' + await kbHmac(kbSigningSecret(env), 'xinzhi-kb-session|' + expires + '.' + sid) };
}

async function kbReadSession(env, token, nowSeconds) {
  const m = /^(\d{1,12})\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(String(token || ''));
  if (!m || Number(m[1]) <= nowSeconds) return '';
  const good = await kbHmac(kbSigningSecret(env), 'xinzhi-kb-session|' + m[1] + '.' + m[2]);
  return kbSame(m[3], good) ? m[2] : '';
}

function kbSessionCookie(value, maxAge) {
  return KB_COOKIE + '=' + value + '; Path=' + KB_PATH + '; Max-Age=' + maxAge + '; HttpOnly; Secure; SameSite=Strict';
}

function kbReadCookie(request, name) {
  for (const part of String(request.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

// ---- responses ----
function kbPage(status, body, extra) {
  const html = '<!doctype html><html lang="zh-Hans"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<meta name="robots" content="noindex,nofollow,noarchive"><title>知识库 · 心知</title><style>'
    + 'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f8fa;color:#1e293b;font:15px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}'
    + 'main{width:min(360px,calc(100vw - 32px));background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:28px 24px;box-shadow:0 2px 12px rgba(15,76,129,.08)}'
    + 'h1{margin:0 0 6px;font-size:20px;color:#0f4c81}p{margin:0 0 16px;color:#64748b;font-size:14px}'
    + 'input{box-sizing:border-box;width:100%;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:16px}'
    + 'button{margin-top:12px;width:100%;padding:10px;border:0;border-radius:8px;background:#0f4c81;color:#fff;font-size:16px;cursor:pointer}'
    + '.err{color:#b91c1c;margin:10px 0 0;font-size:14px}a{color:#0284c7}</style></head><body><main>' + body + '</main></body></html>';
  const headers = new Headers({ ...KB_HEADERS, 'content-type': 'text/html; charset=utf-8' });
  for (const [k, v] of Object.entries(extra || {})) headers.set(k, v);
  return new Response(html, { status, headers });
}

function kbEscape(text) {
  return String(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function kbLoginPage(env, message, status) {
  const siteKey = env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY ? kbEscape(env.TURNSTILE_SITE_KEY) : '';
  return kbPage(status || (message ? 401 : 200),
    '<h1>知识库</h1><p>心血管临床循证参考手册。请输入访问密码。</p>'
    + '<form method="post" action="' + KB_PATH + '" autocomplete="off"><input type="password" name="password" aria-label="访问密码" autofocus required maxlength="' + KB_MAX_PASSWORD_CHARS + '">'
    + (siteKey ? '<div class="cf-turnstile" data-sitekey="' + siteKey + '" style="margin-top:12px"></div><script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>' : '')
    + '<button type="submit">进入</button>' + (message ? '<p class="err" role="alert">' + kbEscape(message) + '</p>' : '') + '</form>'
    + '<p style="margin:16px 0 0"><a href="/">返回心知首页</a></p>',
    status === 429 ? { 'retry-after': '60' } : undefined);
}

function kbDenied(status, retryAfter, clearCookie) {
  const extra = { 'retry-after': String(retryAfter || 60) };
  if (clearCookie) extra['set-cookie'] = kbSessionCookie('', 0);
  if (status === 403) delete extra['retry-after'];
  return kbPage(status, status === 403 ? '<h1>知识库</h1><p>无法访问。</p>' : '<h1>知识库</h1><p>请求过于频繁，访问已被暂时限制。请稍后再试。</p>', extra);
}

async function kbTurnstileOk(env, request, token) {
  if (!env.TURNSTILE_SITE_KEY || !env.TURNSTILE_SECRET_KEY) return true;
  if (!token) return false;
  try {
    const body = new URLSearchParams({ secret: String(env.TURNSTILE_SECRET_KEY), response: String(token).slice(0, 2048), remoteip: kbClientIp(request) });
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(5000) });
    return response.status === 200 && (await response.json()).success === true;
  } catch (e) {
    return false;
  }
}

// The manual is streamed from R2 as stored. When anti-copy is on, a small style+script block is spliced in right after <head>
// as the first bytes go out (the stored file is never modified, and later bytes are not parsed or copied).
async function kbServe(request, env) {
  const bucket = env.KB_STORE;
  if (!bucket || typeof bucket.get !== 'function') return kbPage(503, '<h1>知识库</h1><p>知识库内容尚未配置，请联系管理员。</p>');
  let object;
  try { object = await bucket.get(String(env.KB_OBJECT_KEY || KB_DEFAULT_KEY)); } catch (e) { object = undefined; }
  if (object === undefined) return kbPage(503, '<h1>知识库</h1><p>暂时无法读取内容，请稍后重试。</p>');
  if (!object) return kbPage(503, '<h1>知识库</h1><p>知识库内容尚未上传，请联系管理员。</p>');
  const headers = new Headers(KB_HEADERS);
  headers.set('content-type', 'text/html; charset=utf-8');
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
  if (String(env.KB_ANTI_COPY).toLowerCase() === 'off') {
    headers.set('content-length', String(object.size));
    return new Response(object.body, { status: 200, headers });
  }
  const reader = object.body.getReader();
  let head = new Uint8Array(0), at = -1;
  while (head.length < 4096) {
    const { done, value } = await reader.read();
    if (done) break;
    const joined = new Uint8Array(head.length + value.length);
    joined.set(head); joined.set(value, head.length); head = joined;
    at = new TextDecoder('latin1').decode(head).toLowerCase().indexOf('<head>');
    if (at >= 0) break;
  }
  const inject = new TextEncoder().encode(KB_ANTI_COPY);
  let first = head;
  if (at >= 0) {
    first = new Uint8Array(head.length + inject.length);
    first.set(head.subarray(0, at + 6)); first.set(inject, at + 6); first.set(head.subarray(at + 6), at + 6 + inject.length);
  }
  const body = new ReadableStream({
    start(controller) { controller.enqueue(first); },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close(); else controller.enqueue(value);
    },
    cancel(reason) { return reader.cancel(reason); }
  });
  return new Response(body, { status: 200, headers });
}

async function banKb(env, cfg, request, ipHash, sid, reason) {
  const ttl = cfg.banSeconds;
  await kbPut(env, 'kb:ban:ip:' + ipHash, reason, ttl);
  if (sid) await kbPut(env, 'kb:ban:sid:' + sid, reason, ttl);
  kbLog('ban', { reason, banSeconds: ttl, sid: sid ? sid.slice(0, 8) : undefined, ...kbDescribe(request, ipHash) });
}

async function handleKnowledgeBase(request, env) {
  const url = new URL(request.url);
  const method = request.method;
  if (url.pathname !== KB_PATH) return Response.redirect(url.origin + KB_PATH + url.search, 308);
  if (!env.KB_PASSWORD) return kbPage(503, '<h1>知识库</h1><p>知识库尚未启用，请联系管理员。</p>');
  if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: { ...KB_HEADERS, allow: 'GET, HEAD, POST' } });
  const cfg = kbConfig(env);
  const nowMs = Date.now(), now = Math.floor(nowMs / 1000);
  const ipHash = (await kbHmac(kbSigningSecret(env), 'xinzhi-kb-ip|' + kbClientIp(request))).slice(0, 24);

  // 1. Automation signals: refuse before touching anything else.
  const bot = kbBotReason(request, env);
  if (bot) { kbLog('block', { reason: bot, ...kbDescribe(request, ipHash) }); return kbDenied(403); }

  // 2. Banned IP.
  if (await kbGet(env, 'kb:ban:ip:' + ipHash)) { kbLog('banned_request', { reason: 'ip_banned', ...kbDescribe(request, ipHash) }); return kbDenied(429, cfg.banSeconds, true); }

  // 3. Per-IP request rate (every /kb request counts, logged in or not).
  const session = await kbReadSession(env, kbReadCookie(request, KB_COOKIE), now);
  if (kbCount('ip:' + ipHash, nowMs) > cfg.ratePerIp) {
    await banKb(env, cfg, request, ipHash, session, 'ip_rate_exceeded');
    return kbDenied(429, cfg.banSeconds, true);
  }

  // 4. Valid, not revoked, within its own rate: serve the manual.
  if (session) {
    if (await kbGet(env, 'kb:ban:sid:' + session)) { kbLog('banned_request', { reason: 'session_revoked', sid: session.slice(0, 8), ...kbDescribe(request, ipHash) }); return kbDenied(403, 0, true); }
    if (kbCount('sid:' + session, nowMs) > cfg.ratePerSession) {
      await banKb(env, cfg, request, ipHash, session, 'session_rate_exceeded');
      return kbDenied(429, cfg.banSeconds, true);
    }
    if (method !== 'POST') return kbServe(request, env);
  }
  if (method !== 'POST') return kbLoginPage(env, '');

  // 5. Login attempt: lockout after repeated failures, optional Turnstile, then constant-time password check.
  const failKey = 'kb:fail:' + ipHash;
  let fails = 0;
  try { fails = Number(JSON.parse(await kbGet(env, failKey) || '{}').n) || 0; } catch (e) { fails = 0; }
  if (fails >= cfg.loginMaxFails) {
    kbLog('login_locked', { fails, ...kbDescribe(request, ipHash) });
    return kbDenied(429, cfg.loginLockSeconds);
  }
  const type = String(request.headers.get('content-type') || '');
  let password = '', turnstile = '';
  if (/^application\/x-www-form-urlencoded/i.test(type) && Number(request.headers.get('content-length') || 0) <= 4096) {
    const form = await request.formData();
    password = String(form.get('password') || '').slice(0, KB_MAX_PASSWORD_CHARS);
    turnstile = String(form.get('cf-turnstile-response') || '');
  }
  if (!await kbTurnstileOk(env, request, turnstile)) {
    kbLog('turnstile_failed', kbDescribe(request, ipHash));
    return kbLoginPage(env, '人机验证未通过，请重试。', 403);
  }
  if (!password || !await kbPasswordOk(env, password)) {
    fails++;
    await kbPut(env, failKey, JSON.stringify({ n: fails }), fails >= cfg.loginMaxFails ? cfg.loginLockSeconds : 900);
    kbLog(fails >= cfg.loginMaxFails ? 'login_lockout' : 'login_failed', { fails, ...kbDescribe(request, ipHash) });
    await new Promise(resolve => setTimeout(resolve, 500));
    return kbLoginPage(env, fails >= cfg.loginMaxFails ? '失败次数过多，请稍后再试。' : '密码不正确。', fails >= cfg.loginMaxFails ? 429 : 401);
  }
  const { sid, token } = await kbMakeToken(env, now);
  const headers = new Headers(KB_HEADERS);
  headers.set('location', KB_PATH);
  headers.set('set-cookie', kbSessionCookie(token, KB_SESSION_SECONDS));
  kbLog('login_ok', { sid: sid.slice(0, 8), ...kbDescribe(request, ipHash) });
  return new Response(null, { status: 303, headers });
}
