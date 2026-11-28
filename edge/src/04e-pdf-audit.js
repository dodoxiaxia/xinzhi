// ==== edge/src/04e-pdf-audit.js · Fail-closed D1 per-user PDF download audit log ====
// Uses independent D1 binding env.PDF_AUDIT_DB (table pdf_download_audit; may share physical DB with AI_BUDGET_DB / LIBRARY_DB).
// Missing binding, missing AUDIT_HASH_SALT, or any D1 error MUST fail closed ({ ok: false, status: 503, error: 'audit_unavailable' }).

const PDF_AUDIT_INSERT_SQL =
  'INSERT INTO pdf_download_audit (ts_utc_ms, email_hash, paper_key, result_code, entry_type, ua_hash) ' +
  'VALUES (?1, ?2, ?3, ?4, ?5, ?6)';

function pdfAuditConfigured(env) {
  try {
    return !!(
      env &&
      env.PDF_AUDIT_DB &&
      typeof env.PDF_AUDIT_DB.prepare === 'function' &&
      typeof env.AUDIT_HASH_SALT === 'string' &&
      env.AUDIT_HASH_SALT.trim().length > 0
    );
  } catch {
    return false;
  }
}

function pdfAuditPaperKey(target) {
  const { doi, id } = target && typeof target === 'object' ? target : {};
  const rawDoi = typeof doi === 'string' ? doi.trim() : '';
  if (rawDoi) {
    const cleanDoi = typeof pdfDoi === 'function' ? pdfDoi(rawDoi) : rawDoi.toLowerCase();
    if (/^10\.\d{4,9}\/[^\s\x00-\x1f\x7f]{1,200}$/.test(cleanDoi)) return 'doi:' + cleanDoi;
  }
  const cleanId = typeof id === 'string'
    ? id.trim()
    : (typeof id === 'number' && Number.isFinite(id) ? String(id) : '');
  if (cleanId && /^[A-Za-z0-9_.:-]{1,160}$/.test(cleanId)) return 'id:' + cleanId;
  return 'unknown';
}

async function pdfAuditSha256Hex(text, length) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = [...new Uint8Array(digest)]
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
  return typeof length === 'number' && length > 0 ? hex.slice(0, length) : hex;
}

async function recordPdfDownloadAudit(env, params) {
  if (!pdfAuditConfigured(env)) {
    return { ok: false, status: 503, error: 'audit_unavailable' };
  }
  const opts = params && typeof params === 'object' ? params : {};
  try {
    const salt = env.AUDIT_HASH_SALT.trim();
    const cleanEmail = typeof opts.email === 'string' ? opts.email.trim().toLowerCase() : '';
    const emailHash = cleanEmail
      ? await pdfAuditSha256Hex(salt + '\0' + cleanEmail, 24)
      : 'anon';

    const rawUa = opts.request && opts.request.headers && typeof opts.request.headers.get === 'function'
      ? opts.request.headers.get('user-agent')
      : '';
    const cleanUa = typeof rawUa === 'string' ? rawUa.trim() : '';
    const uaHash = cleanUa
      ? await pdfAuditSha256Hex(salt + '\0ua\0' + cleanUa, 12)
      : '';

    const paperKey = pdfAuditPaperKey({ doi: opts.doi, id: opts.id });
    const resultCode = String(opts.resultCode || 'unknown');
    const entryType = String(opts.entryType || 'unknown');

    const res = await env.PDF_AUDIT_DB.prepare(PDF_AUDIT_INSERT_SQL)
      .bind(Date.now(), emailHash, paperKey, resultCode, entryType, uaHash)
      .run();

    if (res && res.success === true && res.meta && res.meta.changes === 1) {
      return { ok: true };
    }
    return { ok: false, status: 503, error: 'audit_unavailable' };
  } catch {
    return { ok: false, status: 503, error: 'audit_unavailable' };
  }
}
