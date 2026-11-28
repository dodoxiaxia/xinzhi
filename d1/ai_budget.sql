-- D1 AI 生成预算账本与预留明细表结构（ai_budget_ledger / ai_budget_reservations）
--
-- 说明：
-- 1. 由独立的 D1 绑定 env.AI_BUDGET_DB 使用；可指向与 LIBRARY_DB 相同的 D1 数据库，
--    但使用独立表 ai_budget_ledger 与 ai_budget_reservations（与 kv_mirror 互不干扰）。
-- 2. window_key 采用 UTC 时间窗口（与现有 UTC DAILY_CAP / MODEL_CALL_CAP 对齐）：
--    - 日窗口：day:YYYY-MM-DD（window_type = 'day'）
--    - 月窗口：month:YYYY-MM（window_type = 'month'）
-- 3. 金额单位为整数美分（cents）：
--    - cap_cents：该窗口预算上限（默认每日 200 美分 = $2/day，每月 3000 美分 = $30/month）
--    - spent_cents：已结算消耗（整数美分，>= 0）
--    - reserved_cents：进行中请求预占金额（整数美分，>= 0）
--    - anomaly_count：实际 usage 超出保守预占上界而被封顶记账的异常次数（>= 0）
--    - 硬不变式：CHECK (cap_cents >= 0 AND spent_cents >= 0 AND reserved_cents >= 0 AND spent_cents + reserved_cents <= cap_cents)
--    - updated_at：最近更新的 UTC 毫秒时间戳
-- 4. ai_budget_reservations 记录每次模型调用的持久预留 ID（UUID）、可选 task_key 及状态机
--    （reserved -> settled / released / settle_unknown），并配合 reconcile_pending 标志与部分唯一索引
--    (ai_budget_reservations_active_task_key) 在单次原子 D1 batch() 中同时保证预算不超上限与同任务键并发/待对账互斥：
--    - 仅当结算确认成功（settled）或确认未触发模型调用的零扣费释放（released）且 reconcile_pending = 0 时释放 task_key 占用；
--    - 若结算未知（status = 'settle_unknown'，或已提交 settled 但丢回执而被标记 reconcile_pending = 1）或 Worker 在模型调用后异常中止（仍为 reserved），
--      行保持在部分唯一索引中持续阻塞同一 task_key，只能由维护者人工对账核销后才释放（不依赖自动到期）。
-- 5. ai_task_locks 记录进行中请求的短租约（status = 'running'），用于在元数据抓取与重试间隙防止同键并发抢占；
--    其失效或缺失时仍由 ai_budget_reservations 承担最终强一致互斥与待对账阻塞。
-- 6. 执行方式：本仓库和 CI 不自动执行本文件，只能由维护者上线前人工通过 Wrangler 执行：
--      wrangler d1 execute <database-name> --remote --file d1/ai_budget.sql
--    请勿在未授权情况下对生产数据库执行写入。
-- 7. 幂等性：所有建表与建索引语句均使用 IF NOT EXISTS，可安全重复执行。

CREATE TABLE IF NOT EXISTS ai_budget_ledger (
  window_key     TEXT PRIMARY KEY NOT NULL,
  window_type    TEXT NOT NULL CHECK (window_type IN ('day', 'month')),
  cap_cents      INTEGER NOT NULL,
  spent_cents    INTEGER NOT NULL DEFAULT 0,
  reserved_cents INTEGER NOT NULL DEFAULT 0,
  updated_at     INTEGER NOT NULL,
  anomaly_count  INTEGER NOT NULL DEFAULT 0 CHECK (anomaly_count >= 0),
  CHECK (cap_cents >= 0 AND spent_cents >= 0 AND reserved_cents >= 0 AND spent_cents + reserved_cents <= cap_cents)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS ai_budget_ledger_type_updated ON ai_budget_ledger (window_type, updated_at);

CREATE TABLE IF NOT EXISTS ai_budget_reservations (
  reservation_id    TEXT PRIMARY KEY NOT NULL,
  task_key          TEXT,
  day_key           TEXT NOT NULL,
  month_key         TEXT NOT NULL,
  reserved_cents    INTEGER NOT NULL CHECK (reserved_cents > 0),
  actual_cents      INTEGER CHECK (actual_cents IS NULL OR (actual_cents >= 0 AND actual_cents <= reserved_cents)),
  status            TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'released', 'settle_unknown')),
  reconcile_pending INTEGER NOT NULL DEFAULT 0 CHECK (reconcile_pending IN (0, 1)),
  capped_excess     INTEGER NOT NULL DEFAULT 0 CHECK (capped_excess IN (0, 1)),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  settled_at        INTEGER
) WITHOUT ROWID;

CREATE UNIQUE INDEX IF NOT EXISTS ai_budget_reservations_active_task_key
  ON ai_budget_reservations (task_key)
  WHERE task_key IS NOT NULL AND (status IN ('reserved', 'settle_unknown') OR reconcile_pending = 1);
CREATE INDEX IF NOT EXISTS ai_budget_reservations_status_created ON ai_budget_reservations (status, created_at);
CREATE INDEX IF NOT EXISTS ai_budget_reservations_reconcile_created ON ai_budget_reservations (reconcile_pending, created_at);
CREATE INDEX IF NOT EXISTS ai_budget_reservations_task_created ON ai_budget_reservations (task_key, created_at);
CREATE INDEX IF NOT EXISTS ai_budget_reservations_day_status ON ai_budget_reservations (day_key, status);
CREATE INDEX IF NOT EXISTS ai_budget_reservations_month_status ON ai_budget_reservations (month_key, status);

CREATE TABLE IF NOT EXISTS ai_task_locks (
  task_key   TEXT PRIMARY KEY NOT NULL,
  owner      TEXT NOT NULL,
  status     TEXT NOT NULL CHECK (status IN ('running')),
  deadline   INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS ai_task_locks_deadline ON ai_task_locks (deadline);
