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
-- 4. ai_budget_reservations 记录每次模型调用的持久预留 ID（UUID）及状态机（reserved -> settled / released），
--    防止重复结算、跨对象/篡改重放，并支持结算失败/未知时的离线对账核销。
-- 5. 执行方式：本仓库和 CI 不自动执行本文件，只能由维护者上线前人工通过 Wrangler 执行：
--      wrangler d1 execute <database-name> --remote --file d1/ai_budget.sql
--    请勿在未授权情况下对生产数据库执行写入。
-- 6. 幂等性：所有建表与建索引语句均使用 IF NOT EXISTS，可安全重复执行。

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
  reservation_id TEXT PRIMARY KEY NOT NULL,
  day_key        TEXT NOT NULL,
  month_key      TEXT NOT NULL,
  reserved_cents INTEGER NOT NULL CHECK (reserved_cents > 0),
  actual_cents   INTEGER CHECK (actual_cents IS NULL OR (actual_cents >= 0 AND actual_cents <= reserved_cents)),
  status         TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'released')),
  capped_excess  INTEGER NOT NULL DEFAULT 0 CHECK (capped_excess IN (0, 1)),
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  settled_at     INTEGER
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS ai_budget_reservations_status_created ON ai_budget_reservations (status, created_at);
CREATE INDEX IF NOT EXISTS ai_budget_reservations_day_status ON ai_budget_reservations (day_key, status);
CREATE INDEX IF NOT EXISTS ai_budget_reservations_month_status ON ai_budget_reservations (month_key, status);
