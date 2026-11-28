// ==== edge/src/04c-access-identity.js · Cloudflare Access JWT identity verification (RS256) ====
// Fail-closed verification for AI generation endpoints. Never trust spoofable client headers, cookies, or query params.

const ACCESS_CERT_TTL_MS = 300000;
const ACCESS_CERT_REFRESH_COOLDOWN_MS = 10000;
const ACCESS_CERT_TIMEOUT_MS = 8000;
const ACCESS_CERT_MAX_BYTES = 65536;
const ACCESS_CERT_MAX_KEYS = 20;
const ACCESS_MAX_JWT_LENGTH = 16384;
const accessCertCache = new Map();

function clearAccessCertCache() {
  accessCertCache.clear();
}

function normalizeAccessTeamOrigin(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 255) return '';
  const candidate = /^https:\/\//i.test(trimmed) ? trimmed : (trimmed.includes('://') ? '' : 'https://' + trimmed);
  if (!candidate) return '';
  let url;
  try { url = new URL(candidate); } catch { return ''; }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) return '';
  if (url.pathname && url.pathname !== '/') return '';
  const host = url.hostname.toLowerCase();
  if (!host || host.length > 253 || host.includes(':') || /^\d+(?:\.\d+)*$/.test(host) || !host.includes('.')) return '';
  if (/(?:^|\.)(?:localhost|local|internal|invalid|lan|home|onion)$/.test(host)) return '';
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) return '';
  return 'https://' + host;
}

function parseAccessAllowedEmails(raw) {
  const emails = new Set();
  if (typeof raw !== 'string') return emails;
  for (const part of raw.split(/[\s,;]+/)) {
    const email = part.trim().toLowerCase();
    if (!email || email.length > 320) continue;
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) emails.add(email);
  }
  return emails;
}

function accessConfig(env) {
  const teamOrigin = normalizeAccessTeamOrigin(env?.ACCESS_TEAM_DOMAIN);
  const aud = typeof env?.ACCESS_AUD === 'string' ? env.ACCESS_AUD.trim() : '';
  const allowedEmails = parseAccessAllowedEmails(env?.ACCESS_ALLOWED_EMAILS);
  const audValid = !!aud && aud.length <= 512 && !/[\s\x00-\x1f\x7f]/.test(aud);
  return {
    configured: !!(teamOrigin && audValid && allowedEmails.size > 0),
    teamOrigin,
    aud: audValid ? aud : '',
    allowedEmails
  };
}

function accessStatus(env) {
  return { configured: accessConfig(env).configured };
}

function accessDecodeBase64Url(value) {
  if (typeof value !== 'string' || !value || value.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4);
  try {
    return Uint8Array.from(atob(padded), c => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function accessParseJsonObject(bytes) {
  if (!bytes) return null;
  try {
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function accessAudMatches(audClaim, expectedAud) {
  if (typeof audClaim === 'string') return audClaim === expectedAud;
  if (Array.isArray(audClaim)) return audClaim.some(item => typeof item === 'string' && item === expectedAud);
  return false;
}

async function accessReadBoundedText(response, maxBytes, signal) {
  const declared = response.headers && typeof response.headers.get === 'function' ? response.headers.get('content-length') : null;
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) return null;
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    try {
      while (true) {
        const item = await awaitAbort(reader.read(), signal, 'access_jwks_timeout');
        if (item.done) break;
        length += item.value.byteLength;
        if (length > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          return null;
        }
        chunks.push(item.value);
      }
    } catch (error) {
      try { await reader.cancel(); } catch { /* ignore */ }
      throw error;
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }
  const text = await awaitAbort(response.text(), signal, 'access_jwks_timeout');
  if (typeof text !== 'string' || new TextEncoder().encode(text).byteLength > maxBytes) return null;
  return text;
}

async function fetchAccessCertKeys(teamOrigin) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ACCESS_CERT_TIMEOUT_MS);
  try {
    const response = await awaitAbort(
      fetch(teamOrigin + '/cdn-cgi/access/certs', {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: { accept: 'application/json', 'user-agent': 'XinZhiAccessAuth/1.0' }
      }),
      controller.signal,
      'access_jwks_timeout'
    );
    if (!response || response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400) || !response.ok) {
      if (response && response.body && !response.body.locked) { try { response.body.cancel().catch(() => {}); } catch { /* ignore */ } }
      return null;
    }
    const text = await accessReadBoundedText(response, ACCESS_CERT_MAX_BYTES, controller.signal);
    if (!text) return null;
    const payload = JSON.parse(text);
    if (!payload || !Array.isArray(payload.keys) || payload.keys.length > ACCESS_CERT_MAX_KEYS) return null;
    return payload.keys.filter(k =>
      k && typeof k === 'object' && k.kty === 'RSA' &&
      (!k.alg || k.alg === 'RS256') &&
      (!k.use || k.use === 'sig') &&
      typeof k.kid === 'string' && k.kid.length > 0 && k.kid.length <= 128 &&
      typeof k.n === 'string' && typeof k.e === 'string'
    );
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function getAccessJwk(teamOrigin, kid) {
  const now = Date.now();
  const cached = accessCertCache.get(teamOrigin);
  if (cached && cached.until > now) {
    const hit = cached.keys.find(k => k.kid === kid);
    if (hit) return hit;
    if (now - cached.lastFetchedAt < ACCESS_CERT_REFRESH_COOLDOWN_MS) return null;
  }
  const keys = await fetchAccessCertKeys(teamOrigin);
  if (!keys) return null;
  const fetchedAt = Date.now();
  if (accessCertCache.size >= 16) accessCertCache.clear();
  accessCertCache.set(teamOrigin, { keys, until: fetchedAt + ACCESS_CERT_TTL_MS, lastFetchedAt: fetchedAt });
  return keys.find(k => k.kid === kid) || null;
}

async function verifyAccessIdentity(request, env) {
  const cfg = accessConfig(env);
  if (!cfg.configured) return { ok: false, status: 403, error: 'login_required' };
  const rawJwt = request && request.headers && typeof request.headers.get === 'function'
    ? request.headers.get('cf-access-jwt-assertion')
    : '';
  if (typeof rawJwt !== 'string') return { ok: false, status: 403, error: 'login_required' };
  const jwt = rawJwt.trim();
  if (!jwt || jwt.length > ACCESS_MAX_JWT_LENGTH || /\s/.test(jwt)) return { ok: false, status: 403, error: 'login_required' };
  const parts = jwt.split('.');
  if (parts.length !== 3) return { ok: false, status: 403, error: 'login_required' };

  const header = accessParseJsonObject(accessDecodeBase64Url(parts[0]));
  const claims = accessParseJsonObject(accessDecodeBase64Url(parts[1]));
  const sigBytes = accessDecodeBase64Url(parts[2]);
  if (!header || !claims || !sigBytes || !sigBytes.byteLength) return { ok: false, status: 403, error: 'login_required' };

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(header.kid)) {
    return { ok: false, status: 403, error: 'login_required' };
  }

  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== cfg.teamOrigin) return { ok: false, status: 403, error: 'login_required' };
  if (!accessAudMatches(claims.aud, cfg.aud)) return { ok: false, status: 403, error: 'login_required' };
  if (!Number.isInteger(claims.exp) || claims.exp <= now) return { ok: false, status: 403, error: 'login_required' };
  if (claims.nbf !== undefined && (!Number.isInteger(claims.nbf) || claims.nbf > now)) {
    return { ok: false, status: 403, error: 'login_required' };
  }
  if (claims.iat !== undefined && !Number.isInteger(claims.iat)) {
    return { ok: false, status: 403, error: 'login_required' };
  }
  if (typeof claims.email !== 'string' || !claims.email.trim() || claims.email.length > 320) {
    return { ok: false, status: 403, error: 'login_required' };
  }

  const jwk = await getAccessJwk(cfg.teamOrigin, header.kid);
  if (!jwk) return { ok: false, status: 403, error: 'login_required' };

  let verified = false;
  try {
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    verified = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sigBytes, new TextEncoder().encode(parts[0] + '.' + parts[1]));
  } catch {
    verified = false;
  }
  if (!verified) return { ok: false, status: 403, error: 'login_required' };

  const email = claims.email.trim().toLowerCase();
  if (!cfg.allowedEmails.has(email)) return { ok: false, status: 403, error: 'access_denied', email };
  return { ok: true, email };
}
