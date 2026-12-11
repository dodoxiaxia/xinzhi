'use strict';
// 知识库 (/kb): server-side password gate, abuse limits and private R2 object. All fixtures, no network.
const fs = require('fs'), vm = require('vm'), assert = require('assert'), path = require('path');
const source = fs.readFileSync(path.join(__dirname, '../edge/_worker.js'), 'utf8').replace('export default {', 'globalThis.worker = {');
const logs = [];
let clock = 1800000000000;
class FakeDate extends Date { static now() { return clock; } }
const ctx = vm.createContext({URL, URLSearchParams, Response, Request, Headers, TextEncoder, TextDecoder, ReadableStream, AbortController, AbortSignal, Date: FakeDate, setTimeout, clearTimeout,
  crypto: require('crypto').webcrypto, fetch: async () => { throw Error('unexpected network'); }, console: {log: line => logs.push(String(line)), error() {}, warn() {}}});
vm.runInContext(source, ctx);

const PASSWORD = 'synthetic-pass';
const BODY = '<!DOCTYPE html>\n<html lang="zh-Hans">\n<head>\n<title>manual fixture</title>\n</head><body>' + 'x'.repeat(9000) + '</body></html>';
const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const reads = [];
const bucket = {async get(key) { reads.push(key); const bytes = Buffer.from(BODY); return {size: bytes.length, body: new Response(bytes).body}; }};
const kvStore = new Map(), kvWrites = [];
const kv = {
  async get(key) { return kvStore.has(key) ? kvStore.get(key) : null; },
  async put(key, value, options) { kvWrites.push({key, value, ttl: options && options.expirationTtl}); kvStore.set(key, value); }
};
let ipCounter = 0;
const newIp = () => '203.0.113.' + (++ipCounter);
const env = extra => ({KB_PASSWORD: PASSWORD, KB_STORE: bucket, QL_KV: kv, ASSETS: {fetch: async () => { throw Error('static asset must not be used'); }}, ...extra});
function req(ip, options = {}) {
  const headers = {'user-agent': CHROME, 'accept-language': 'zh-CN', 'cf-connecting-ip': ip, ...(options.headers || {})};
  for (const key of Object.keys(headers)) if (headers[key] === undefined) delete headers[key];
  const request = new Request(options.url || 'https://site.test/kb', {method: options.method || 'GET', headers, body: options.body});
  if (options.cf) Object.defineProperty(request, 'cf', {value: options.cf});
  return request;
}
const send = (ip, options, e) => ctx.worker.fetch(req(ip, options), e || env());
const login = (ip, password, e, extra) => send(ip, {method: 'POST', headers: {'content-type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams({password, ...(extra || {})}).toString()}, e);
const cookieOf = response => /kb_session=[^;]+/.exec(response.headers.get('set-cookie'))[0];
const stripInjection = text => text.replace(/<style>html,body\{-webkit-user-select[\s\S]*?<\/script>/, '');

(async () => {
  // ---- 1. Not logged in: form only; the bucket is never read ----
  let ip = newIp();
  let r = await send(ip);
  assert.equal(r.status, 200);
  const page = await r.text();
  assert(page.includes('type="password"') && !page.includes('manual fixture') && !page.includes('turnstile'));
  assert.equal(reads.length, 0);
  for (const [name, value] of [['cache-control', 'private, no-store'], ['x-frame-options', 'DENY'], ['content-security-policy', "frame-ancestors 'none'"], ['x-robots-tag', 'noindex, nofollow, noarchive']]) assert.equal(r.headers.get(name), value, name);
  for (const cookie of ['kb_session=1', 'kb_session=9999999999.' + '0'.repeat(32) + '.' + '0'.repeat(64), 'kb_session=1.' + '0'.repeat(32) + '.' + '0'.repeat(64)]) {
    r = await send(ip, {headers: {cookie}});
    assert((await r.text()).includes('type="password"'), cookie);
  }
  assert.equal(reads.length, 0);

  // ---- 2. Automation signals are refused with 403 before anything else ----
  const botCases = [
    ['no user agent', {'user-agent': ''}], ['curl', {'user-agent': 'curl/8.4.0'}], ['python', {'user-agent': 'python-requests/2.31'}], ['wget', {'user-agent': 'Wget/1.21'}],
    ['headless', {'user-agent': 'Mozilla/5.0 HeadlessChrome/120.0 Safari/537.36'}], ['googlebot', {'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'}],
    ['no accept-language', {'accept-language': undefined}]];
  for (const [name, headers] of botCases) {
    r = await send(newIp(), {headers});
    assert.equal(r.status, 403, name);
    assert(!(await r.text()).includes('type="password"'), name);
  }
  r = await send(newIp(), {cf: {asn: 16509}});
  assert.equal(r.status, 403, 'datacenter asn');
  r = await send(newIp(), {cf: {asn: 16509}}, env({KB_BLOCK_ASNS: 'off'}));
  assert.equal(r.status, 200);
  r = await send(newIp(), {cf: {asn: 4134}});
  assert.equal(r.status, 200, 'ordinary ISP asn');
  r = await send(newIp(), {cf: {botManagement: {score: 5}}});
  assert.equal(r.status, 403, 'cloudflare bot score');
  r = await send(newIp(), {cf: {asn: 4134, botManagement: {score: 90, verifiedBot: false}}});
  assert.equal(r.status, 200);
  assert(logs.some(line => /"kb":"block"/.test(line) && /automation_user_agent/.test(line)), 'blocks are logged');
  assert.equal(reads.length, 0);

  // ---- 3. Wrong passwords: 401, no cookie, lockout after 5 failures even for the right password ----
  ip = newIp();
  for (let i = 1; i <= 4; i++) { r = await login(ip, 'wrong'); assert.equal(r.status, 401); assert(!r.headers.get('set-cookie')); }
  r = await login(ip, 'wrong');
  assert.equal(r.status, 429);
  r = await login(ip, PASSWORD);
  assert.equal(r.status, 429, 'locked out, right password refused');
  assert(!r.headers.get('set-cookie'));
  assert(logs.some(line => /"kb":"login_lockout"/.test(line)) && logs.some(line => /"kb":"login_locked"/.test(line)));
  const lockWrite = kvWrites.filter(w => w.key.startsWith('kb:fail:')).pop();
  assert.equal(lockWrite.ttl, 1800);
  clock += 1801 * 1000; // lock expires
  kvStore.clear();
  r = await login(ip, PASSWORD);
  assert.equal(r.status, 303, 'lock expires');
  r = await login(newIp(), '');
  assert.equal(r.status, 401);

  // ---- 4. Good login: signed, HttpOnly, Secure, SameSite=Strict, scoped, 7 days ----
  ip = newIp();
  r = await login(ip, PASSWORD);
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), '/kb');
  const setCookie = r.headers.get('set-cookie');
  for (const part of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/kb', 'Max-Age=604800']) assert(setCookie.includes(part), part);
  assert(!setCookie.includes(PASSWORD));
  const cookie = cookieOf(r);

  // ---- 5. With the cookie the private object streams from R2, anti-copy spliced in after <head>, rest untouched ----
  r = await send(ip, {headers: {cookie}});
  assert.equal(r.status, 200);
  const served = await r.text();
  assert(served.startsWith('<!DOCTYPE html>\n<html lang="zh-Hans">\n<head><style>'));
  assert(served.includes('contextmenu') && served.includes('@media print'));
  assert.equal(stripInjection(served), BODY, 'stored bytes are unchanged apart from the spliced block');
  assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(r.headers.get('cache-control'), 'private, no-store');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.deepEqual(reads, ['kb/manual.html']);
  r = await send(ip, {headers: {cookie}}, env({KB_ANTI_COPY: 'off'}));
  assert.equal(await r.text(), BODY);
  r = await send(ip, {method: 'HEAD', headers: {cookie}});
  assert.equal(r.status, 200); assert.equal(await r.text(), '');

  // ---- 6. Cookie signed with another secret / after a password change is rejected ----
  r = await send(ip, {headers: {cookie}}, env({KB_COOKIE_SECRET: 'synthetic-key'}));
  assert((await r.text()).includes('type="password"'));
  r = await send(ip, {headers: {cookie}}, env({KB_PASSWORD: 'synthetic-other'}));
  assert((await r.text()).includes('type="password"'));

  // ---- 7. Logged-in session scraping: >20 requests in a minute revokes the cookie and bans session + IP ----
  ip = newIp();
  const scraper = cookieOf(await login(ip, PASSWORD));
  const sid = scraper.split('=')[1].split('.')[1];
  for (let i = 1; i <= 20; i++) assert.equal((await send(ip, {headers: {cookie: scraper}})).status, 200, 'request ' + i);
  r = await send(ip, {headers: {cookie: scraper}});
  assert.equal(r.status, 429, 'request 21 triggers the ban');
  assert(/kb_session=;.*Max-Age=0/.test(r.headers.get('set-cookie')), 'cookie is cleared in the browser');
  assert(r.headers.get('retry-after'));
  assert(kvStore.has('kb:ban:sid:' + sid) && [...kvStore.keys()].some(k => k.startsWith('kb:ban:ip:')), 'session and IP bans stored');
  assert([...kvStore.keys()].every(k => !k.includes(ip)), 'no raw IP in KV keys');
  assert.equal(kvWrites.filter(w => w.key.startsWith('kb:ban:')).every(w => w.ttl === 3600), true);
  const banLog = logs.filter(line => /"kb":"ban"/.test(line)).pop();
  assert(banLog.includes('session_rate_exceeded') && banLog.includes(ip) && banLog.includes(sid.slice(0, 8)));
  assert(!logs.join('\n').includes(scraper.split('=')[1]) && !logs.join('\n').includes(PASSWORD), 'logs never contain the cookie value or password');
  // The revoked session is dead from any IP; the banned IP is refused even with a fresh login.
  r = await send(newIp(), {headers: {cookie: scraper}});
  assert.equal(r.status, 403, 'revoked session refused elsewhere');
  r = await login(ip, PASSWORD);
  assert.equal(r.status, 429, 'banned IP cannot log in again');
  assert(!r.headers.get('set-cookie') || /Max-Age=0/.test(r.headers.get('set-cookie')));
  r = await send(ip);
  assert.equal(r.status, 429);
  // The ban ends after the configured time (1 hour) in memory and KV.
  clock += 3601 * 1000; kvStore.clear();
  r = await login(ip, PASSWORD);
  assert.equal(r.status, 303, 'ban expired');

  // ---- 8. IP rate without any cookie: >30 requests a minute bans the IP ----
  ip = newIp();
  for (let i = 1; i <= 30; i++) assert.equal((await send(ip)).status, 200);
  r = await send(ip);
  assert.equal(r.status, 429);
  assert(logs.filter(line => /"kb":"ban"/.test(line)).pop().includes('ip_rate_exceeded'));
  r = await send(ip);
  assert.equal(r.status, 429);
  assert(logs.some(line => /"kb":"banned_request"/.test(line)));

  // ---- 9. Thresholds are configurable ----
  ip = newIp();
  const tight = env({KB_RATE_SESSION_PER_MIN: '2', KB_RATE_IP_PER_MIN: '50', KB_BAN_SECONDS: '120'});
  const tightCookie = cookieOf(await login(ip, PASSWORD, tight));
  assert.equal((await send(ip, {headers: {cookie: tightCookie}}, tight)).status, 200);
  assert.equal((await send(ip, {headers: {cookie: tightCookie}}, tight)).status, 200);
  assert.equal((await send(ip, {headers: {cookie: tightCookie}}, tight)).status, 429);
  assert.equal(kvWrites.filter(w => w.key.startsWith('kb:ban:')).pop().ttl, 120);
  // A normal reader who reloads a few times a minute is fine.
  ip = newIp();
  const normal = cookieOf(await login(ip, PASSWORD));
  for (let i = 0; i < 5; i++) assert.equal((await send(ip, {headers: {cookie: normal}})).status, 200);

  // ---- 10. Without QL_KV the in-memory counters and bans still apply ----
  ip = newIp();
  const noKv = env({QL_KV: undefined});
  for (let i = 0; i < 30; i++) await send(ip, {}, noKv);
  assert.equal((await send(ip, {}, noKv)).status, 429);
  assert.equal((await send(ip, {}, noKv)).status, 429);

  // ---- 11. Optional Turnstile: verified on the server, fails closed ----
  const withTurnstile = env({TURNSTILE_SITE_KEY: 'site-key-fixture', TURNSTILE_SECRET_KEY: 'secret-key-fixture'});
  ip = newIp();
  r = await send(ip, {}, withTurnstile);
  const widget = await r.text();
  assert(widget.includes('cf-turnstile') && widget.includes('site-key-fixture') && !widget.includes('secret-key-fixture'));
  let verifyCalls = [], verdict = false;
  ctx.fetch = async (url, init) => { verifyCalls.push({url: String(url), init}); return Response.json({success: verdict}); };
  r = await login(ip, PASSWORD, withTurnstile);
  assert.equal(r.status, 403, 'no token');
  assert.equal(verifyCalls.length, 0);
  r = await login(ip, PASSWORD, withTurnstile, {'cf-turnstile-response': 'token'});
  assert.equal(r.status, 403, 'turnstile says no');
  assert.equal(verifyCalls[0].url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
  assert.equal(verifyCalls[0].init.redirect, 'manual');
  verdict = true;
  r = await login(ip, 'wrong', withTurnstile, {'cf-turnstile-response': 'token'});
  assert.equal(r.status, 401);
  r = await login(ip, PASSWORD, withTurnstile, {'cf-turnstile-response': 'token'});
  assert.equal(r.status, 303);
  ctx.fetch = async () => { throw Error('down'); };
  r = await login(newIp(), PASSWORD, withTurnstile, {'cf-turnstile-response': 'token'});
  assert.equal(r.status, 403, 'verification outage fails closed');
  ctx.fetch = async () => { throw Error('unexpected network'); };

  // ---- 12. Not configured, odd methods, trailing slash; nothing is served from static assets ----
  r = await send(newIp(), {headers: {cookie}}, env({KB_PASSWORD: undefined}));
  assert.equal(r.status, 503);
  const readsBefore = reads.length;
  ip = newIp();
  const okCookie = cookieOf(await login(ip, PASSWORD));
  r = await send(ip, {headers: {cookie: okCookie}}, env({KB_STORE: undefined}));
  assert.equal(r.status, 503); assert(!(await r.text()).includes('manual fixture'));
  r = await send(ip, {headers: {cookie: okCookie}}, env({KB_STORE: {get: async () => null}}));
  assert.equal(r.status, 503);
  assert.equal(reads.length, readsBefore);
  r = await send(newIp(), {method: 'DELETE'});
  assert.equal(r.status, 405);
  r = await send(newIp(), {url: 'https://site.test/kb/'});
  assert.equal(r.status, 308); assert.equal(r.headers.get('location'), 'https://site.test/kb');

  console.log('kb gate tests passed');
})().catch(error => { console.error(error); process.exit(1); });
