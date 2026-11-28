// ==== edge/src/04d-ai-budget.js · Fail-closed D1 AI budget ledger (UTC day/month caps in integer cents) ====
// Uses independent D1 binding env.AI_BUDGET_DB (tables ai_budget_ledger + ai_budget_reservations).
// Missing binding, missing/invalid price config, invalid request body/max_tokens, or any D1 error MUST fail closed.
//
// Env vars (all integer values; verify pricing against active LLM_MODEL before go-live):
//   - AI_BUDGET_DAILY_CENTS        (optional, default 200  = $2.00/UTC day; 0 disables generation)
//   - AI_BUDGET_MONTHLY_CENTS      (optional, default 3000 = $30.00/UTC month; 0 disables generation)
//   - AI_MODEL_INPUT_CENTS_PER_M   (REQUIRED positive integer cents / 1M input tokens; fail-closed if missing/0/invalid)
//   - AI_MODEL_OUTPUT_CENTS_PER_M  (REQUIRED positive integer cents / 1M output tokens; fail-closed if missing/0/invalid)

const AI_BUDGET_DEFAULT_DAILY_CENTS = 200;
const AI_BUDGET_DEFAULT_MONTHLY_CENTS = 3000;
const AI_BUDGET_INPUT_OVERHEAD_TOKENS = 64;
const AI_BUDGET_MAX_BODY_BYTES = 524288; // 512 KiB UTF-8 hard limit on serialized upstream request JSON
const AI_RECONCILE_TTL_SECONDS = 86400;
const AI_RECONCILE_REASON = '本次生成的计费结果待核对，暂不能重新生成；已有缓存仍可正常阅读。';

// Pending-reconciliation locks live in QL_KV (ai:reconcile:<kvKey>, 24h TTL) rather than querying
// D1 ai_budget_reservations WHERE status = 'reserved', because a committed D1 settlement whose
// receipt/ACK was lost in transit already transitioned the D1 row to 'settled' while still
// returning budget_settlement_unknown to the Worker/client.
function aiReconcileKey(kvKey) {
  return 'ai:reconcile:' + kvKey;
}

async function getAIReconcileLock(env, kvKey) {
  if (!env || !env.QL_KV || !kvKey) return null;
  let raw;
  try {
    raw = await env.QL_KV.get(aiReconcileKey(kvKey));
  } catch {
    return { version: 1, code: 'budget_reconcile_pending', reason: AI_RECONCILE_REASON };
  }
  if (!raw) return null;
  if (typeof raw === 'object') {
    if (Number.isFinite(raw.expiresAt) && raw.expiresAt <= Date.now()) return null;
    return raw;
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && Number.isFinite(parsed.expiresAt) && parsed.expiresAt <= Date.now()) return null;
    return parsed || { version: 1, code: 'budget_reconcile_pending', reason: AI_RECONCILE_REASON };
  } catch {
    return { version: 1, code: 'budget_reconcile_pending', reason: AI_RECONCILE_REASON };
  }
}

async function markAIReconcilePending(env, kvKey, details = {}) {
  if (!env || !env.QL_KV || !kvKey) return false;
  const payload = {
    version: 1,
    code: 'budget_reconcile_pending',
    kvKey,
    reservationId: typeof details.reservationId === 'string' ? details.reservationId : '',
    reason: AI_RECONCILE_REASON,
    createdAt: new Date().toISOString(),
    expiresAt: Date.now() + AI_RECONCILE_TTL_SECONDS * 1000
  };
  try {
    await env.QL_KV.put(aiReconcileKey(kvKey), JSON.stringify(payload), { expirationTtl: AI_RECONCILE_TTL_SECONDS });
    return true;
  } catch {
    return false;
  }
}

const AI_BUDGET_SELECT_SQL =
  'SELECT window_key, window_type, cap_cents, spent_cents, reserved_cents FROM ai_budget_ledger WHERE window_key IN (?1, ?2)';

// Dual-window atomic admission relies on D1/SQLite batch() transactional semantics:
// 1. D1 batch() executes all statements inside a single implicit SQLite transaction (all-or-nothing).
// 2. Neither upsert carries a skipping WHERE clause, so any window exceeding cap_cents directly violates
//    ai_budget_ledger's CHECK (spent_cents + reserved_cents <= cap_cents) and raises SQLITE_CONSTRAINT.
// 3. Because the CHECK error aborts the entire batch transaction, SQLite automatically rolls back any
//    preceding statement (e.g. day_key succeeded before month_key failed), leaving zero leaked reservations
//    and no row in ai_budget_reservations without needing a second compensating D1 release call.
const AI_BUDGET_RESERVE_LEDGER_SQL =
  'INSERT INTO ai_budget_ledger (window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at, anomaly_count) ' +
  'VALUES (?1, ?2, ?3, 0, ?4, ?5, 0) ' +
  'ON CONFLICT(window_key) DO UPDATE SET ' +
  'cap_cents = excluded.cap_cents, ' +
  'reserved_cents = ai_budget_ledger.reserved_cents + excluded.reserved_cents, ' +
  'updated_at = excluded.updated_at';

const AI_BUDGET_INSERT_RESERVATION_SQL =
  'INSERT INTO ai_budget_reservations ' +
  '(reservation_id, day_key, month_key, reserved_cents, actual_cents, status, capped_excess, created_at, updated_at, settled_at) ' +
  "VALUES (?1, ?2, ?3, ?4, NULL, 'reserved', 0, ?5, ?5, NULL)";

// Settlement updates both windows and transitions the persistent reservation row atomically.
// The WHERE EXISTS predicate binds (reservation_id, status='reserved', day_key, month_key, reserved_cents)
// so duplicate settlement or replayed/tampered parameters produce 0 row changes across all three statements.
const AI_BUDGET_SETTLE_LEDGER_SQL =
  'UPDATE ai_budget_ledger ' +
  'SET reserved_cents = reserved_cents - ?4, ' +
  'spent_cents = spent_cents + ?5, ' +
  'anomaly_count = anomaly_count + ?6, ' +
  'updated_at = ?7 ' +
  'WHERE window_key = ?1 ' +
  'AND reserved_cents >= ?4 ' +
  'AND EXISTS (' +
  'SELECT 1 FROM ai_budget_reservations r ' +
  "WHERE r.reservation_id = ?8 AND r.status = 'reserved' " +
  'AND r.day_key = ?2 AND r.month_key = ?3 AND r.reserved_cents = ?4' +
  ')';

const AI_BUDGET_SETTLE_RESERVATION_SQL =
  'UPDATE ai_budget_reservations ' +
  "SET status = 'settled', actual_cents = ?4, capped_excess = ?5, updated_at = ?6, settled_at = ?6 " +
  "WHERE reservation_id = ?1 AND status = 'reserved' AND day_key = ?2 AND month_key = ?3 AND reserved_cents = ?7";

function aiBudgetBound(env) {
  try {
    return !!(env && env.AI_BUDGET_DB && typeof env.AI_BUDGET_DB.prepare === 'function' && typeof env.AI_BUDGET_DB.batch === 'function');
  } catch {
    return false;
  }
}

function parseBudgetNonNegInt(raw, fallback) {
  if (raw === undefined || raw === null) return { ok: true, value: fallback };
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 ? { ok: true, value: raw } : { ok: false, value: null };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, value: fallback };
    if (!/^\d+$/.test(trimmed)) return { ok: false, value: null };
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= 0 ? { ok: true, value: n } : { ok: false, value: null };
  }
  return { ok: false, value: null };
}

function parseBudgetPosInt(raw) {
  if (raw === undefined || raw === null) return { ok: false, value: null };
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? { ok: true, value: raw } : { ok: false, value: null };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || !/^\d+$/.test(trimmed)) return { ok: false, value: null };
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n > 0 ? { ok: true, value: n } : { ok: false, value: null };
  }
  return { ok: false, value: null };
}

function readBudgetConfig(env) {
  const daily = parseBudgetNonNegInt(env && env.AI_BUDGET_DAILY_CENTS, AI_BUDGET_DEFAULT_DAILY_CENTS);
  const monthly = parseBudgetNonNegInt(env && env.AI_BUDGET_MONTHLY_CENTS, AI_BUDGET_DEFAULT_MONTHLY_CENTS);
  const inputPrice = parseBudgetPosInt(env && env.AI_MODEL_INPUT_CENTS_PER_M);
  const outputPrice = parseBudgetPosInt(env && env.AI_MODEL_OUTPUT_CENTS_PER_M);
  return {
    valid: daily.ok && monthly.ok && inputPrice.ok && outputPrice.ok,
    dailyCapCents: daily.value,
    monthlyCapCents: monthly.value,
    inputCentsPerM: inputPrice.value,
    outputCentsPerM: outputPrice.value
  };
}

function utcBudgetWindows(nowMs = Date.now()) {
  const iso = new Date(nowMs).toISOString();
  return {
    dayKey: 'day:' + iso.slice(0, 10),
    monthKey: 'month:' + iso.slice(0, 7),
    nowMs
  };
}

function budgetConfigStatus(env) {
  const cfg = readBudgetConfig(env);
  return {
    configured: aiBudgetBound(env) && cfg.valid,
    dailyCapCents: cfg.dailyCapCents,
    monthlyCapCents: cfg.monthlyCapCents
  };
}

function validateAIRequestBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.toJSON === 'function') {
    return { ok: false, error: 'invalid_request' };
  }
  const maxTokens = body.max_tokens;
  if (typeof maxTokens !== 'number' || !Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
    return { ok: false, error: 'invalid_max_tokens' };
  }
  let json;
  try {
    json = JSON.stringify(body);
  } catch {
    return { ok: false, error: 'invalid_request' };
  }
  if (typeof json !== 'string' || !json) {
    return { ok: false, error: 'invalid_request' };
  }
  const bytes = new TextEncoder().encode(json).byteLength;
  if (bytes > AI_BUDGET_MAX_BODY_BYTES) {
    return { ok: false, error: 'request_too_large' };
  }
  return { ok: true, body, json, bytes, maxTokens };
}

function computeAIReserveCents(validatedBody, cfg) {
  if (!cfg || !cfg.valid) throw Error('ai_budget_unavailable');
  if (!validatedBody || !validatedBody.ok) {
    throw Error(validatedBody && validatedBody.error === 'request_too_large' ? 'model_context_limit' : 'model_request_invalid');
  }
  // Provable conservative upper bound: every UTF-8 byte of the serialized request JSON
  // is at most 1 input token, plus fixed framing overhead; output tokens are capped by body.max_tokens.
  const inputTokensUpper = validatedBody.bytes + AI_BUDGET_INPUT_OVERHEAD_TOKENS;
  const maxTokens = validatedBody.maxTokens;
  const numerator = inputTokensUpper * cfg.inputCentsPerM + maxTokens * cfg.outputCentsPerM;
  if (!Number.isFinite(numerator) || !Number.isSafeInteger(numerator) || numerator <= 0) {
    throw Error('ai_budget_unavailable');
  }
  const cents = Math.ceil(numerator / 1000000);
  if (!Number.isSafeInteger(cents) || cents < 1) {
    throw Error('ai_budget_unavailable');
  }
  return Math.max(1, cents);
}

function estimateAIReserveCents(body, env) {
  const cfg = readBudgetConfig(env);
  if (!cfg.valid) throw Error('ai_budget_unavailable');
  const validated = validateAIRequestBody(body);
  return computeAIReserveCents(validated, cfg);
}

function isBudgetCheckConstraintError(err) {
  const msg = String((err && (err.message || (err.cause && err.cause.message))) || err || '');
  return /CHECK\s+constraint\s+failed|SQLITE_CONSTRAINT_CHECK|SQLITE_CONSTRAINT/i.test(msg);
}

async function readWindowRows(env, dayKey, monthKey) {
  let result;
  try {
    result = await env.AI_BUDGET_DB.prepare(AI_BUDGET_SELECT_SQL).bind(dayKey, monthKey).all();
  } catch {
    return null;
  }
  if (!result || result.success === false || !Array.isArray(result.results)) {
    return null;
  }
  const byKey = new Map();
  for (const row of result.results) {
    if (row && typeof row.window_key === 'string') byKey.set(row.window_key, row);
  }
  return byKey;
}

async function checkAIBudgetAvailable(env) {
  const cfg = readBudgetConfig(env);
  if (!aiBudgetBound(env) || !cfg.valid) return { ok: false, status: 503, error: 'budget_unavailable' };
  if (cfg.dailyCapCents < 1) return { ok: false, status: 429, error: 'budget_exhausted', window: 'day' };
  if (cfg.monthlyCapCents < 1) return { ok: false, status: 429, error: 'budget_exhausted', window: 'month' };
  const { dayKey, monthKey } = utcBudgetWindows();
  const byKey = await readWindowRows(env, dayKey, monthKey);
  if (!byKey) return { ok: false, status: 503, error: 'budget_unavailable' };
  for (const [windowType, key, cap] of [['day', dayKey, cfg.dailyCapCents], ['month', monthKey, cfg.monthlyCapCents]]) {
    const row = byKey.get(key);
    if (!row) continue;
    const spent = Number(row.spent_cents);
    const reserved = Number(row.reserved_cents);
    if (!Number.isSafeInteger(spent) || spent < 0 || !Number.isSafeInteger(reserved) || reserved < 0) {
      return { ok: false, status: 503, error: 'budget_unavailable' };
    }
    if (spent + reserved >= cap) {
      return { ok: false, status: 429, error: 'budget_exhausted', window: windowType };
    }
  }
  return { ok: true, exhausted: false };
}

async function reserveAIBudget(env, body) {
  const cfg = readBudgetConfig(env);
  if (!aiBudgetBound(env) || !cfg.valid) return { ok: false, status: 503, error: 'budget_unavailable' };
  const validated = validateAIRequestBody(body);
  if (!validated.ok) {
    return { ok: false, status: validated.error === 'request_too_large' ? 413 : 400, error: validated.error };
  }
  let reserveCents;
  try {
    reserveCents = computeAIReserveCents(validated, cfg);
  } catch {
    return { ok: false, status: 503, error: 'budget_unavailable' };
  }
  if (cfg.dailyCapCents < 1 || reserveCents > cfg.dailyCapCents) {
    return { ok: false, status: 429, error: 'budget_exhausted', window: 'day' };
  }
  if (cfg.monthlyCapCents < 1 || reserveCents > cfg.monthlyCapCents) {
    return { ok: false, status: 429, error: 'budget_exhausted', window: 'month' };
  }
  const { dayKey, monthKey, nowMs } = utcBudgetWindows();
  const reservationId = crypto.randomUUID();
  let batchResults;
  try {
    batchResults = await env.AI_BUDGET_DB.batch([
      env.AI_BUDGET_DB.prepare(AI_BUDGET_RESERVE_LEDGER_SQL).bind(dayKey, 'day', cfg.dailyCapCents, reserveCents, nowMs),
      env.AI_BUDGET_DB.prepare(AI_BUDGET_RESERVE_LEDGER_SQL).bind(monthKey, 'month', cfg.monthlyCapCents, reserveCents, nowMs),
      env.AI_BUDGET_DB.prepare(AI_BUDGET_INSERT_RESERVATION_SQL).bind(reservationId, dayKey, monthKey, reserveCents, nowMs)
    ]);
  } catch (err) {
    const constraintErr = isBudgetCheckConstraintError(err);
    const byKey = await readWindowRows(env, dayKey, monthKey);
    if (byKey) {
      for (const [windowType, key, cap] of [['day', dayKey, cfg.dailyCapCents], ['month', monthKey, cfg.monthlyCapCents]]) {
        const row = byKey.get(key);
        const spent = row ? Number(row.spent_cents) : 0;
        const reserved = row ? Number(row.reserved_cents) : 0;
        if (!Number.isSafeInteger(spent) || spent < 0 || !Number.isSafeInteger(reserved) || reserved < 0) {
          return { ok: false, status: 503, error: 'budget_unavailable' };
        }
        if (spent + reserved + reserveCents > cap) {
          return { ok: false, status: 429, error: 'budget_exhausted', window: windowType };
        }
      }
    }
    if (constraintErr) {
      return { ok: false, status: 429, error: 'budget_exhausted', window: 'day' };
    }
    return { ok: false, status: 503, error: 'budget_unavailable' };
  }
  if (!Array.isArray(batchResults) || batchResults.length !== 3 ||
      batchResults.some(r => !r || r.success === false || !r.meta || r.meta.changes !== 1)) {
    return { ok: false, status: 503, error: 'budget_unavailable' };
  }
  return {
    ok: true,
    settled: false,
    reservationId,
    cents: reserveCents,
    dayKey,
    monthKey,
    inputCentsPerM: cfg.inputCentsPerM,
    outputCentsPerM: cfg.outputCentsPerM
  };
}

function parseAIUsageTokens(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const rawIn = usage.prompt_tokens !== undefined ? usage.prompt_tokens : usage.input_tokens;
  const rawOut = usage.completion_tokens !== undefined ? usage.completion_tokens : usage.output_tokens;
  if (typeof rawIn !== 'number' || typeof rawOut !== 'number') return null;
  if (!Number.isFinite(rawIn) || !Number.isFinite(rawOut) || rawIn < 0 || rawOut < 0) return null;
  return { inputTokens: rawIn, outputTokens: rawOut };
}

async function settleAIBudget(env, reservation, usageOrNull) {
  const res = reservation && reservation.reservation && typeof reservation.reservation === 'object' ? reservation.reservation : reservation;
  if (!res || typeof res !== 'object') {
    return { ok: false, settled: false, error: 'budget_settlement_unknown' };
  }
  if (res.settled) {
    return { ok: true, settled: false, alreadySettled: true };
  }
  if (typeof res.reservationId !== 'string' || !res.reservationId ||
      !Number.isSafeInteger(res.cents) || res.cents <= 0 ||
      typeof res.dayKey !== 'string' || !res.dayKey ||
      typeof res.monthKey !== 'string' || !res.monthKey) {
    return { ok: false, settled: false, error: 'budget_settlement_unknown' };
  }

  const cfg = readBudgetConfig(env);
  const inputCentsPerM = Number.isSafeInteger(res.inputCentsPerM) && res.inputCentsPerM > 0
    ? res.inputCentsPerM
    : cfg.inputCentsPerM;
  const outputCentsPerM = Number.isSafeInteger(res.outputCentsPerM) && res.outputCentsPerM > 0
    ? res.outputCentsPerM
    : cfg.outputCentsPerM;
  if (!Number.isSafeInteger(inputCentsPerM) || inputCentsPerM <= 0 ||
      !Number.isSafeInteger(outputCentsPerM) || outputCentsPerM <= 0) {
    return { ok: false, settled: false, error: 'budget_settlement_unknown' };
  }

  const tokens = parseAIUsageTokens(usageOrNull);
  let calculatedCents;
  if (tokens) {
    if (tokens.inputTokens === 0 && tokens.outputTokens === 0) {
      calculatedCents = 0;
    } else {
      const rawCents = (tokens.inputTokens * inputCentsPerM + tokens.outputTokens * outputCentsPerM) / 1000000;
      if (!Number.isFinite(rawCents)) {
        calculatedCents = res.cents + 1;
      } else if (rawCents <= 0) {
        calculatedCents = 0;
      } else {
        const rounded = Math.ceil(rawCents);
        calculatedCents = Number.isSafeInteger(rounded) ? Math.max(1, rounded) : res.cents + 1;
      }
    }
  } else {
    calculatedCents = res.cents;
  }

  const cappedExcess = calculatedCents > res.cents ? 1 : 0;
  const actualCents = cappedExcess ? res.cents : calculatedCents;
  if (cappedExcess) {
    console.warn('ai budget: usage exceeded reservation; capped to reserved amount');
  }

  if (!aiBudgetBound(env)) {
    return { ok: false, settled: false, error: 'budget_settlement_unknown', actualCents };
  }
  const nowMs = Date.now();
  try {
    const batchResults = await env.AI_BUDGET_DB.batch([
      env.AI_BUDGET_DB.prepare(AI_BUDGET_SETTLE_LEDGER_SQL).bind(
        res.dayKey, res.dayKey, res.monthKey, res.cents, actualCents, cappedExcess, nowMs, res.reservationId
      ),
      env.AI_BUDGET_DB.prepare(AI_BUDGET_SETTLE_LEDGER_SQL).bind(
        res.monthKey, res.dayKey, res.monthKey, res.cents, actualCents, cappedExcess, nowMs, res.reservationId
      ),
      env.AI_BUDGET_DB.prepare(AI_BUDGET_SETTLE_RESERVATION_SQL).bind(
        res.reservationId, res.dayKey, res.monthKey, actualCents, cappedExcess, nowMs, res.cents
      )
    ]);
    if (!Array.isArray(batchResults) || batchResults.length !== 3 ||
        batchResults.some(r => !r || r.success === false || !r.meta || r.meta.changes !== 1)) {
      console.warn('ai budget: settlement unknown');
      return { ok: false, settled: false, error: 'budget_settlement_unknown', actualCents, reservedCents: res.cents };
    }
    res.settled = true;
    return {
      ok: true,
      settled: true,
      reservationId: res.reservationId,
      actualCents,
      reservedCents: res.cents,
      cappedExcess: !!cappedExcess
    };
  } catch {
    console.warn('ai budget: settlement unknown');
    return { ok: false, settled: false, error: 'budget_settlement_unknown', actualCents, reservedCents: res.cents };
  }
}
