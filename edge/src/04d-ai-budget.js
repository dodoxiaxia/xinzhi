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
const AI_RECONCILE_REASON = '本次生成的计费结果待核对，暂不能重新生成；已有缓存仍可正常阅读。';
const AI_BUDGET_UNAVAILABLE_REASON = '预算账本暂不可用，暂不能生成；已有缓存仍可正常阅读。';

// Authoritative task-key occupation and pending-reconciliation locks live in strongly consistent D1
// (ai_budget_reservations + ai_task_locks). QL_KV (ai:reconcile:<kvKey>) is written only as an
// optional best-effort hint and is NEVER relied upon for admission decisions or GET status.
function aiReconcileKey(kvKey) {
  return 'ai:reconcile:' + kvKey;
}

const AI_BUDGET_SELECT_SQL =
  'SELECT window_key, window_type, cap_cents, spent_cents, reserved_cents FROM ai_budget_ledger WHERE window_key IN (?1, ?2)';

const AI_BUDGET_ACTIVE_RESERVATION_SQL =
  'SELECT reservation_id, task_key, status, reconcile_pending, created_at, updated_at ' +
  'FROM ai_budget_reservations ' +
  "WHERE task_key = ?1 AND (status IN ('reserved', 'settle_unknown') OR reconcile_pending = 1) " +
  'ORDER BY created_at DESC LIMIT 1';

const AI_TASK_LOCK_SELECT_SQL =
  'SELECT task_key, owner, status, deadline, updated_at FROM ai_task_locks WHERE task_key = ?1 LIMIT 1';

const AI_TASK_LOCK_CLAIM_SQL =
  'INSERT INTO ai_task_locks (task_key, owner, status, deadline, created_at, updated_at) ' +
  "SELECT ?1, ?2, 'running', ?3, ?4, ?4 " +
  'WHERE NOT EXISTS (' +
  'SELECT 1 FROM ai_budget_reservations r ' +
  "WHERE r.task_key = ?1 AND (r.status IN ('reserved', 'settle_unknown') OR r.reconcile_pending = 1)" +
  ') ' +
  'ON CONFLICT(task_key) DO UPDATE SET ' +
  'owner = excluded.owner, ' +
  "status = 'running', " +
  'deadline = excluded.deadline, ' +
  'created_at = excluded.created_at, ' +
  'updated_at = excluded.updated_at ' +
  "WHERE ai_task_locks.status = 'running' AND ai_task_locks.deadline <= ?4";

const AI_TASK_LOCK_RELEASE_SQL =
  "DELETE FROM ai_task_locks WHERE task_key = ?1 AND owner = ?2 AND status = 'running'";

// Dual-window atomic admission + task_key occupation relies on D1/SQLite batch() transactional semantics:
// 1. D1 batch() executes all statements inside a single implicit SQLite transaction (all-or-nothing).
// 2. Neither ledger upsert carries a skipping WHERE clause, so any window exceeding cap_cents directly violates
//    ai_budget_ledger's CHECK (spent_cents + reserved_cents <= cap_cents) and raises SQLITE_CONSTRAINT.
// 3. Inserting into ai_budget_reservations with task_key enforces the partial unique index
//    ai_budget_reservations_active_task_key atomically inside the same batch().
// 4. Any CHECK or UNIQUE failure aborts the entire batch transaction, rolling back all preceding statements.
const AI_BUDGET_RESERVE_LEDGER_SQL =
  'INSERT INTO ai_budget_ledger (window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at, anomaly_count) ' +
  'VALUES (?1, ?2, ?3, 0, ?4, ?5, 0) ' +
  'ON CONFLICT(window_key) DO UPDATE SET ' +
  'cap_cents = excluded.cap_cents, ' +
  'reserved_cents = ai_budget_ledger.reserved_cents + excluded.reserved_cents, ' +
  'updated_at = excluded.updated_at';

const AI_BUDGET_INSERT_RESERVATION_SQL =
  'INSERT INTO ai_budget_reservations ' +
  '(reservation_id, task_key, day_key, month_key, reserved_cents, actual_cents, status, reconcile_pending, capped_excess, created_at, updated_at, settled_at) ' +
  "VALUES (?1, ?2, ?3, ?4, ?5, NULL, 'reserved', 0, 0, ?6, ?6, NULL)";

// Settlement updates both windows and transitions the persistent reservation row atomically.
// 1. AI_BUDGET_SETTLE_GUARD_SQL executes first inside the same batch() transaction and triggers a CHECK
//    constraint error if the reservation or either ledger window is missing or has insufficient reserved_cents.
// 2. Settlement keeps reconcile_pending = 1 inside the batch() so the task_key stays occupied in the partial
//    unique index even if the receipt is lost; only after D1 confirms batch() success does settleAIBudget
//    explicitly clear reconcile_pending = 0 by reservation_id.
const AI_BUDGET_SETTLE_GUARD_SQL =
  'INSERT INTO ai_budget_ledger (window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at, anomaly_count) ' +
  "SELECT '__guard_invalid__', 'invalid', -1, 0, 0, 0, 0 " +
  'WHERE NOT (' +
  '?5 >= 0 AND ?5 <= ?4 ' +
  'AND EXISTS (' +
  'SELECT 1 FROM ai_budget_reservations r ' +
  "WHERE r.reservation_id = ?1 AND r.status = 'reserved' " +
  'AND r.day_key = ?2 AND r.month_key = ?3 AND r.reserved_cents = ?4' +
  ') ' +
  'AND EXISTS (' +
  'SELECT 1 FROM ai_budget_ledger d ' +
  "WHERE d.window_key = ?2 AND d.window_type = 'day' AND d.reserved_cents >= ?4 " +
  'AND d.spent_cents + d.reserved_cents - ?4 + ?5 <= d.cap_cents' +
  ') ' +
  'AND EXISTS (' +
  'SELECT 1 FROM ai_budget_ledger m ' +
  "WHERE m.window_key = ?3 AND m.window_type = 'month' AND m.reserved_cents >= ?4 " +
  'AND m.spent_cents + m.reserved_cents - ?4 + ?5 <= m.cap_cents' +
  ')' +
  ')';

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
  "SET status = 'settled', actual_cents = ?4, reconcile_pending = 1, capped_excess = ?5, updated_at = ?6, settled_at = ?6 " +
  "WHERE reservation_id = ?1 AND status = 'reserved' AND day_key = ?2 AND month_key = ?3 AND reserved_cents = ?7";

const AI_BUDGET_UNLOCK_SETTLED_SQL =
  'UPDATE ai_budget_reservations ' +
  'SET reconcile_pending = 0, updated_at = ?2 ' +
  "WHERE reservation_id = ?1 AND status = 'settled' AND reconcile_pending = 1";

const AI_BUDGET_RELEASE_GUARD_SQL =
  'INSERT INTO ai_budget_ledger (window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at, anomaly_count) ' +
  "SELECT '__guard_invalid__', 'invalid', -1, 0, 0, 0, 0 " +
  'WHERE NOT (' +
  'EXISTS (' +
  'SELECT 1 FROM ai_budget_reservations r ' +
  "WHERE r.reservation_id = ?1 AND r.status = 'reserved' " +
  'AND r.day_key = ?2 AND r.month_key = ?3 AND r.reserved_cents = ?4' +
  ') ' +
  'AND EXISTS (' +
  'SELECT 1 FROM ai_budget_ledger d ' +
  "WHERE d.window_key = ?2 AND d.window_type = 'day' AND d.reserved_cents >= ?4" +
  ') ' +
  'AND EXISTS (' +
  'SELECT 1 FROM ai_budget_ledger m ' +
  "WHERE m.window_key = ?3 AND m.window_type = 'month' AND m.reserved_cents >= ?4" +
  ')' +
  ')';

const AI_BUDGET_RELEASE_LEDGER_SQL =
  'UPDATE ai_budget_ledger ' +
  'SET reserved_cents = reserved_cents - ?4, ' +
  'updated_at = ?5 ' +
  'WHERE window_key = ?1 ' +
  'AND reserved_cents >= ?4 ' +
  'AND EXISTS (' +
  'SELECT 1 FROM ai_budget_reservations r ' +
  "WHERE r.reservation_id = ?6 AND r.status = 'reserved' " +
  'AND r.day_key = ?2 AND r.month_key = ?3 AND r.reserved_cents = ?4' +
  ')';

const AI_BUDGET_RELEASE_RESERVATION_SQL =
  'UPDATE ai_budget_reservations ' +
  "SET status = 'released', actual_cents = 0, reconcile_pending = 1, updated_at = ?4, settled_at = ?4 " +
  "WHERE reservation_id = ?1 AND status = 'reserved' AND day_key = ?2 AND month_key = ?3 AND reserved_cents = ?5";

const AI_BUDGET_UNLOCK_RELEASED_SQL =
  'UPDATE ai_budget_reservations ' +
  'SET reconcile_pending = 0, updated_at = ?2 ' +
  "WHERE reservation_id = ?1 AND status = 'released' AND reconcile_pending = 1";

const AI_BUDGET_MARK_RECONCILE_BY_ID_SQL =
  'UPDATE ai_budget_reservations ' +
  "SET status = CASE WHEN status = 'reserved' THEN 'settle_unknown' ELSE status END, " +
  'reconcile_pending = 1, ' +
  'updated_at = ?2 ' +
  'WHERE reservation_id = ?1';

const AI_BUDGET_MARK_RECONCILE_BY_TASK_KEY_SQL =
  'UPDATE ai_budget_reservations ' +
  "SET status = CASE WHEN status = 'reserved' THEN 'settle_unknown' ELSE status END, " +
  'reconcile_pending = 1, ' +
  'updated_at = ?2 ' +
  "WHERE task_key = ?1 AND (status IN ('reserved', 'settle_unknown') OR reconcile_pending = 1)";

async function readD1TaskState(env, taskKey) {
  if (!aiBudgetBound(env)) {
    return { ok: false, error: 'budget_unavailable', reservation: null, lock: null };
  }
  if (!taskKey || typeof taskKey !== 'string') {
    return { ok: true, reservation: null, lock: null };
  }
  try {
    const [resQ, lockQ] = await Promise.all([
      env.AI_BUDGET_DB.prepare(AI_BUDGET_ACTIVE_RESERVATION_SQL).bind(taskKey).all(),
      env.AI_BUDGET_DB.prepare(AI_TASK_LOCK_SELECT_SQL).bind(taskKey).all()
    ]);
    if (!resQ || resQ.success === false || !Array.isArray(resQ.results) ||
        !lockQ || lockQ.success === false || !Array.isArray(lockQ.results)) {
      return { ok: false, error: 'budget_unavailable', reservation: null, lock: null };
    }
    return {
      ok: true,
      reservation: resQ.results[0] || null,
      lock: lockQ.results[0] || null
    };
  } catch {
    return { ok: false, error: 'budget_unavailable', reservation: null, lock: null };
  }
}

function isD1RunningLockActive(lock, nowMs = Date.now()) {
  return !!(lock && lock.status === 'running' && Number.isFinite(Number(lock.deadline)) && Number(lock.deadline) > nowMs);
}

async function getAIReconcileLock(env, kvKey) {
  if (!kvKey) return null;
  const state = await readD1TaskState(env, kvKey);
  if (!state.ok) {
    return { version: 1, code: 'budget_unavailable', unavailable: true, kvKey, reason: AI_BUDGET_UNAVAILABLE_REASON };
  }
  const res = state.reservation;
  if (!res) return null;
  if (Number(res.reconcile_pending) === 1 || res.status === 'settle_unknown') {
    return {
      version: 1,
      code: 'budget_reconcile_pending',
      kvKey,
      reservationId: typeof res.reservation_id === 'string' ? res.reservation_id : '',
      status: res.status,
      reconcilePending: true,
      reason: AI_RECONCILE_REASON
    };
  }
  if (res.status === 'reserved' && !isD1RunningLockActive(state.lock)) {
    return {
      version: 1,
      code: 'budget_reconcile_pending',
      kvKey,
      reservationId: typeof res.reservation_id === 'string' ? res.reservation_id : '',
      status: res.status,
      reconcilePending: true,
      reason: AI_RECONCILE_REASON
    };
  }
  return null;
}

async function checkD1TaskAdmission(env, kvKey) {
  const state = await readD1TaskState(env, kvKey);
  if (!state.ok) {
    return { ok: false, status: 503, body: { ok: false, error: 'budget_unavailable', canGenerate: false } };
  }
  const res = state.reservation;
  const running = isD1RunningLockActive(state.lock);
  if (res) {
    const rid = typeof res.reservation_id === 'string' ? res.reservation_id : '';
    if (Number(res.reconcile_pending) === 1 || res.status === 'settle_unknown' || !running) {
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          error: 'budget_reconcile_pending',
          reconcilePending: true,
          canGenerate: false,
          reservationId: rid,
          reason: AI_RECONCILE_REASON
        }
      };
    }
    return {
      ok: false,
      status: 409,
      body: {
        ok: false,
        error: 'in_progress',
        taskStatus: 'waiting',
        task: { status: 'waiting', retryAfterSeconds: 3 },
        retryAfterSeconds: 3,
        reservationId: rid
      }
    };
  }
  if (running) {
    return {
      ok: false,
      status: 409,
      body: {
        ok: false,
        error: 'in_progress',
        taskStatus: 'waiting',
        task: { status: 'waiting', retryAfterSeconds: 3 },
        retryAfterSeconds: 3
      }
    };
  }
  return { ok: true };
}

async function claimD1TaskLock(env, kvKey, lease) {
  if (!aiBudgetBound(env) || !kvKey || !lease || typeof lease.owner !== 'string') {
    return { ok: false, status: 503, body: { ok: false, error: 'budget_unavailable', canGenerate: false } };
  }
  const nowMs = Date.now();
  let result;
  try {
    result = await env.AI_BUDGET_DB.prepare(AI_TASK_LOCK_CLAIM_SQL)
      .bind(kvKey, lease.owner, lease.deadline, nowMs)
      .run();
  } catch {
    return { ok: false, status: 503, body: { ok: false, error: 'budget_unavailable', canGenerate: false } };
  }
  if (!result || result.success === false) {
    return { ok: false, status: 503, body: { ok: false, error: 'budget_unavailable', canGenerate: false } };
  }
  if (!result.meta || result.meta.changes !== 1) {
    const admission = await checkD1TaskAdmission(env, kvKey);
    if (!admission.ok) return admission;
    return {
      ok: false,
      status: 409,
      body: {
        ok: false,
        error: 'in_progress',
        taskStatus: 'waiting',
        task: { status: 'waiting', retryAfterSeconds: 3 },
        retryAfterSeconds: 3
      }
    };
  }
  return { ok: true };
}

async function releaseD1TaskLock(env, kvKey, owner) {
  if (!aiBudgetBound(env) || !kvKey || !owner) return false;
  try {
    const res = await env.AI_BUDGET_DB.prepare(AI_TASK_LOCK_RELEASE_SQL).bind(kvKey, owner).run();
    return !!(res && res.success !== false);
  } catch {
    return false;
  }
}

async function markAIReconcilePending(env, kvKey, details = {}) {
  const reservationId = typeof details.reservationId === 'string' ? details.reservationId : '';
  let d1Updated = false;
  if (aiBudgetBound(env) && (reservationId || kvKey)) {
    try {
      const res = reservationId
        ? await env.AI_BUDGET_DB.prepare(AI_BUDGET_MARK_RECONCILE_BY_ID_SQL).bind(reservationId, Date.now()).run()
        : await env.AI_BUDGET_DB.prepare(AI_BUDGET_MARK_RECONCILE_BY_TASK_KEY_SQL).bind(kvKey, Date.now()).run();
      d1Updated = !!(res && res.success !== false);
    } catch {
      d1Updated = false;
    }
  }
  if (env && env.QL_KV && kvKey) {
    const payload = {
      version: 1,
      code: 'budget_reconcile_pending',
      kvKey,
      reservationId,
      reason: AI_RECONCILE_REASON,
      createdAt: new Date().toISOString()
    };
    try {
      await env.QL_KV.put(aiReconcileKey(kvKey), JSON.stringify(payload));
    } catch { /* KV is advisory only; D1 holds the authoritative lock */ }
  }
  return d1Updated;
}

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

function isTaskKeyUniqueConstraintError(err) {
  const msg = String((err && (err.message || (err.cause && err.cause.message))) || err || '');
  return /UNIQUE\s+constraint\s+failed|SQLITE_CONSTRAINT_UNIQUE/i.test(msg);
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

async function reserveAIBudget(env, body, taskKeyOpt = null) {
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
  const taskKey = typeof taskKeyOpt === 'string' && taskKeyOpt
    ? taskKeyOpt
    : (env && typeof env.AI_TASK_KEY === 'string' && env.AI_TASK_KEY ? env.AI_TASK_KEY : null);
  const { dayKey, monthKey, nowMs } = utcBudgetWindows();
  const reservationId = crypto.randomUUID();
  let batchResults;
  try {
    batchResults = await env.AI_BUDGET_DB.batch([
      env.AI_BUDGET_DB.prepare(AI_BUDGET_RESERVE_LEDGER_SQL).bind(dayKey, 'day', cfg.dailyCapCents, reserveCents, nowMs),
      env.AI_BUDGET_DB.prepare(AI_BUDGET_RESERVE_LEDGER_SQL).bind(monthKey, 'month', cfg.monthlyCapCents, reserveCents, nowMs),
      env.AI_BUDGET_DB.prepare(AI_BUDGET_INSERT_RESERVATION_SQL).bind(reservationId, taskKey, dayKey, monthKey, reserveCents, nowMs)
    ]);
  } catch (err) {
    const uniqueErr = isTaskKeyUniqueConstraintError(err);
    const constraintErr = isBudgetCheckConstraintError(err);
    if (taskKey && (uniqueErr || constraintErr)) {
      const state = await readD1TaskState(env, taskKey);
      if (!state.ok) {
        return { ok: false, status: 503, error: 'budget_unavailable' };
      }
      if (state.reservation) {
        const rid = typeof state.reservation.reservation_id === 'string' ? state.reservation.reservation_id : '';
        if (Number(state.reservation.reconcile_pending) === 1 || state.reservation.status === 'settle_unknown') {
          return {
            ok: false,
            status: 409,
            error: 'budget_reconcile_pending',
            reconcilePending: true,
            canGenerate: false,
            reservationId: rid,
            reason: AI_RECONCILE_REASON
          };
        }
        return { ok: false, status: 409, error: 'in_progress', reservationId: rid };
      }
      if (uniqueErr) {
        return { ok: false, status: 409, error: 'in_progress' };
      }
    }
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
    if (uniqueErr) {
      return { ok: false, status: 409, error: 'in_progress' };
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
    taskKey,
    cents: reserveCents,
    dayKey,
    monthKey,
    inputCentsPerM: cfg.inputCentsPerM,
    outputCentsPerM: cfg.outputCentsPerM
  };
}

function guardBatchResultsOk(batchResults) {
  return Array.isArray(batchResults) &&
    batchResults.length === 4 &&
    batchResults[0] &&
    batchResults[0].success !== false &&
    batchResults[0].meta &&
    batchResults[0].meta.changes === 0 &&
    batchResults.slice(1).every(r => r && r.success !== false && r.meta && r.meta.changes === 1);
}

async function unlockReservationById(env, sql, reservationId) {
  let unlockRes;
  try {
    unlockRes = await env.AI_BUDGET_DB.prepare(sql)
      .bind(reservationId, Date.now())
      .run();
  } catch {
    return false;
  }
  return !!(unlockRes && unlockRes.success !== false && unlockRes.meta && unlockRes.meta.changes === 1);
}

async function releaseAIBudget(env, reservation) {
  const res = reservation && reservation.reservation && typeof reservation.reservation === 'object' ? reservation.reservation : reservation;
  if (!res || typeof res !== 'object') {
    return { ok: false, released: false, error: 'budget_settlement_unknown' };
  }
  if (res.settled || res.released) {
    return { ok: true, released: true, alreadyHandled: true };
  }
  if (typeof res.reservationId !== 'string' || !res.reservationId ||
      !Number.isSafeInteger(res.cents) || res.cents <= 0 ||
      typeof res.dayKey !== 'string' || !res.dayKey ||
      typeof res.monthKey !== 'string' || !res.monthKey) {
    return { ok: false, released: false, error: 'budget_settlement_unknown' };
  }
  if (!aiBudgetBound(env)) {
    return { ok: false, released: false, error: 'budget_settlement_unknown' };
  }
  const nowMs = Date.now();
  try {
    const batchResults = await env.AI_BUDGET_DB.batch([
      env.AI_BUDGET_DB.prepare(AI_BUDGET_RELEASE_GUARD_SQL).bind(
        res.reservationId, res.dayKey, res.monthKey, res.cents
      ),
      env.AI_BUDGET_DB.prepare(AI_BUDGET_RELEASE_LEDGER_SQL).bind(
        res.dayKey, res.dayKey, res.monthKey, res.cents, nowMs, res.reservationId
      ),
      env.AI_BUDGET_DB.prepare(AI_BUDGET_RELEASE_LEDGER_SQL).bind(
        res.monthKey, res.dayKey, res.monthKey, res.cents, nowMs, res.reservationId
      ),
      env.AI_BUDGET_DB.prepare(AI_BUDGET_RELEASE_RESERVATION_SQL).bind(
        res.reservationId, res.dayKey, res.monthKey, nowMs, res.cents
      )
    ]);
    if (!guardBatchResultsOk(batchResults)) {
      return { ok: false, released: false, error: 'budget_settlement_unknown' };
    }
    const unlocked = await unlockReservationById(env, AI_BUDGET_UNLOCK_RELEASED_SQL, res.reservationId);
    if (!unlocked) {
      return { ok: false, released: false, error: 'budget_settlement_unknown' };
    }
    res.released = true;
    return { ok: true, released: true, reservationId: res.reservationId };
  } catch {
    return { ok: false, released: false, error: 'budget_settlement_unknown' };
  }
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
      env.AI_BUDGET_DB.prepare(AI_BUDGET_SETTLE_GUARD_SQL).bind(
        res.reservationId, res.dayKey, res.monthKey, res.cents, actualCents
      ),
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
    if (!guardBatchResultsOk(batchResults)) {
      console.warn('ai budget: settlement unknown');
      return { ok: false, settled: false, error: 'budget_settlement_unknown', actualCents, reservedCents: res.cents };
    }
    const unlocked = await unlockReservationById(env, AI_BUDGET_UNLOCK_SETTLED_SQL, res.reservationId);
    if (!unlocked) {
      console.warn('ai budget: settlement unlock unknown');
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
