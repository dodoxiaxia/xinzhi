# 上线清单：AI 生成实名权限（Cloudflare Access）与 D1 预算硬上限

本清单记录代码合并后，维护者在 Cloudflare 控制台与命令行手工生效所需的全部步骤。**任何实际域名、团队标识、AUD、邮箱白名单、D1 数据库 ID 或密钥均不写入仓库。**

## 1. 手工步骤完成前的系统行为（安全默认状态）

当代码已部署到 Cloudflare Pages、但下方 Cloudflare Access 与 D1 配置尚未全部应用时：

- **只读缓存完整保留**：匿名读者对已有 AI 缓存的 `GET /api/ql`、`GET /api/ai`（`quicklook`、`translate`、`title`、`brief`、`study`、`compare`）及 `POST` 缓存命中（含 `compare` 的单篇缓存组装 `cache-assembly`）均正常返回 `200`，前端展示与静态阅读不受影响。
- **生成路径 fail-closed**：所有未命中缓存、即将触发摘要抓取或大模型调用的 `POST /api/ql` 与 `POST /api/ai` 请求一律拒绝（`403 login_required` / `503 budget_unavailable`），不会发起外部元数据抓取，不会调用大模型，也不会退回 KV 放行。
- **`status` 报告**：`GET /api/ai?task=status` 集中返回当前请求态 `canGenerate`（对匿名请求返回 `authRequired: true`、`canGenerate: false`，以及 `accessConfigured` / `budgetConfigured` / `authenticated` / `budgetExhausted` 的布尔状态，不泄露配置值或金额）。

## 2. 第一步：执行 D1 预算表 DDL（或带账迁移）并绑定 `AI_BUDGET_DB`

> [!IMPORTANT]
> **`d1/ai_budget.sql` 仅用于首次建库**（全新 D1 库，或目标库中尚不存在预算表）。该文件全部使用 `CREATE TABLE IF NOT EXISTS` 与 `CREATE INDEX IF NOT EXISTS`：若目标库已存在早期旧版表（例如缺少 `task_key`、`reconcile_pending`、`anomaly_count` 或旧版 `CHECK` 约束），直接执行 `d1/ai_budget.sql` **不会**补齐缺失列或更新旧 `CHECK` 约束，且在随后创建部分唯一索引 `ai_budget_reservations_active_task_key` 时会直接报错 `no such column: task_key`。

1. 确认使用的 D1 数据库（可复用与 `LIBRARY_DB` 相同的 D1 实例，新建独立表 `ai_budget_ledger`、`ai_budget_reservations` 与 `ai_task_locks`，与 `kv_mirror` 互不干扰；也可单独新建 D1 库）。**执行 DDL 前，必须先运行以下远程只读查询**，确认目标库是否已存在旧版 `ai_budget_ledger` / `ai_budget_reservations` / `ai_task_locks` 及其行数：
   ```sh
   wrangler d1 execute <database-name> --remote --command "SELECT type, name, sql FROM sqlite_master WHERE name IN ('ai_budget_ledger', 'ai_budget_reservations', 'ai_task_locks', 'ai_budget_reservations_active_task_key') ORDER BY type, name;"
   ```
   若上方查询返回已有任意表，继续只读检查表结构与行数：
   ```sh
   wrangler d1 execute <database-name> --remote --command "PRAGMA table_info(ai_budget_ledger);"
   wrangler d1 execute <database-name> --remote --command "PRAGMA table_info(ai_budget_reservations);"
   wrangler d1 execute <database-name> --remote --command "SELECT 'ai_budget_ledger' AS tbl, COUNT(*) AS cnt FROM ai_budget_ledger UNION ALL SELECT 'ai_budget_reservations' AS tbl, COUNT(*) AS cnt FROM ai_budget_reservations;"
   ```
   按查询结果分三种情况处理：
   - **情况 A（首次建库：三张表均不存在）**：直接进入下方第 2 步执行 `d1/ai_budget.sql`。
   - **情况 B（存在旧表但两表均为空 `cnt = 0`）**：先只读核实确认无业务数据后删去旧空表，再执行第 2 步 `d1/ai_budget.sql`（禁止直接在旧空表上运行 `d1/ai_budget.sql`）：
     ```sh
     wrangler d1 execute <database-name> --remote --command "DROP TABLE IF EXISTS ai_budget_reservations; DROP TABLE IF EXISTS ai_budget_ledger; DROP TABLE IF EXISTS ai_task_locks;"
     ```
   - **情况 C（旧表已有历史账目 `cnt > 0`，例如 `b6cba81` 风格旧表无 `task_key` / `reconcile_pending` / `anomaly_count` 等）**：**严禁删表清空数据，也严禁直接执行 `d1/ai_budget.sql`**，必须先完成以下**保账迁移**（保留全部历史窗口金额与 `reservation_id`）：
     1. 先只读导出/查看现有账本与预留明细，并列出旧表中所有无法关联 `task_key` 的历史未完结悬账（`status = 'reserved'`）：
        ```sh
        wrangler d1 execute <database-name> --remote --command "SELECT window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at FROM ai_budget_ledger ORDER BY window_key;"
        wrangler d1 execute <database-name> --remote --command "SELECT reservation_id, day_key, month_key, reserved_cents, actual_cents, status, created_at, updated_at FROM ai_budget_reservations WHERE status = 'reserved' ORDER BY created_at ASC;"
        ```
     2. **先核销旧悬账**：在切换表结构前，逐笔对照上游账单核销所有旧 `status = 'reserved'` 记录（确认已扣费的按 `actual_cents` 更新日/月窗口 `reserved_cents` 与 `spent_cents` 并把预留置为 `settled`；确认未调用的释放日/月窗口 `reserved_cents` 并置为 `released, actual_cents = 0`），直到下列查询返回 `0`：
        ```sh
        wrangler d1 execute <database-name> --remote --command "SELECT COUNT(*) AS pending_cnt FROM ai_budget_reservations WHERE status = 'reserved';"
        ```
     3. **表重建迁移并保留历史数据**（SQLite 不支持用 `ALTER TABLE` 修改 `status` 的 `CHECK` 约束以加入 `'settle_unknown'`，也不支持补加表级 `CHECK` 或 `WITHOUT ROWID`，因此需用新表迁移后切换；若 `PRAGMA table_info` 显示旧表原本没有 `capped_excess` 列，请把下面 `SELECT` 中的 `capped_excess` 改为 `0`；若旧版 `ai_budget_ledger` 已有 `anomaly_count` 列，请把下面对应位置的 `0` 改为 `anomaly_count`）。将以下 SQL 写入 `migrate_ai_budget.sql` 并执行：
        ```sql
        CREATE TABLE ai_budget_ledger_new (
          window_key     TEXT PRIMARY KEY NOT NULL,
          window_type    TEXT NOT NULL CHECK (window_type IN ('day', 'month')),
          cap_cents      INTEGER NOT NULL,
          spent_cents    INTEGER NOT NULL DEFAULT 0,
          reserved_cents INTEGER NOT NULL DEFAULT 0,
          updated_at     INTEGER NOT NULL,
          anomaly_count  INTEGER NOT NULL DEFAULT 0 CHECK (anomaly_count >= 0),
          CHECK (cap_cents >= 0 AND spent_cents >= 0 AND reserved_cents >= 0 AND spent_cents + reserved_cents <= cap_cents)
        ) WITHOUT ROWID;

        INSERT INTO ai_budget_ledger_new (window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at, anomaly_count)
        SELECT window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at, 0
        FROM ai_budget_ledger;

        DROP TABLE ai_budget_ledger;
        ALTER TABLE ai_budget_ledger_new RENAME TO ai_budget_ledger;
        CREATE INDEX IF NOT EXISTS ai_budget_ledger_type_updated ON ai_budget_ledger (window_type, updated_at);

        CREATE TABLE ai_budget_reservations_new (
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

        INSERT INTO ai_budget_reservations_new (
          reservation_id, task_key, day_key, month_key, reserved_cents, actual_cents,
          status, reconcile_pending, capped_excess, created_at, updated_at, settled_at
        )
        SELECT
          reservation_id, NULL, day_key, month_key, reserved_cents, actual_cents,
          status, 0, capped_excess, created_at, updated_at, settled_at
        FROM ai_budget_reservations;

        DROP TABLE ai_budget_reservations;
        ALTER TABLE ai_budget_reservations_new RENAME TO ai_budget_reservations;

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
        ```
        ```sh
        wrangler d1 execute <database-name> --remote --file migrate_ai_budget.sql
        ```
        迁移完成后跳到第 3 步做结构与索引谓词验收，并抽查历史窗口金额与 `reservation_id` 是否完整保留。
2. **仅首次建库（情况 A，或情况 B 已清空旧空表后）**：在本地使用已授权的 Wrangler 手工执行建表 DDL：
   ```sh
   wrangler d1 execute <database-name> --remote --file d1/ai_budget.sql
   ```
3. 验证表结构与部分唯一索引定义（**必须同时查出 `sql` 列并核对部分唯一索引谓词，不能只查 `type, name`**）：
   ```sh
   wrangler d1 execute <database-name> --remote --command "SELECT type, name, sql FROM sqlite_master WHERE (type='table' AND name IN ('ai_budget_ledger', 'ai_budget_reservations', 'ai_task_locks')) OR (type='index' AND name = 'ai_budget_reservations_active_task_key') ORDER BY type, name;"
   ```
   核对输出中：
   - `ai_budget_reservations_active_task_key` 的 `sql` 必须为 `ai_budget_reservations (task_key)` 上的 `UNIQUE INDEX`，且包含完整部分唯一索引谓词 `WHERE task_key IS NOT NULL AND (status IN ('reserved', 'settle_unknown') OR reconcile_pending = 1)`；
   - `ai_budget_ledger` 的 `sql` 包含 `anomaly_count` 与 `CHECK (cap_cents >= 0 AND spent_cents >= 0 AND reserved_cents >= 0 AND spent_cents + reserved_cents <= cap_cents)`；
   - `ai_budget_reservations` 的 `sql` 包含 `task_key`、`reconcile_pending`、`capped_excess` 以及包含 `'settle_unknown'` 的 `status` `CHECK` 约束；`ai_task_locks` 已存在。
4. 在 Cloudflare Dashboard → Workers & Pages → `dryz-xinzhi` → Settings → Bindings → Production：
   - 添加 **D1 database** 绑定，Variable name 填写 **`AI_BUDGET_DB`**，选择上述数据库。

## 3. 第二步：核价并显式配置模型单价与预算上限变量（Production）

在 `dryz-xinzhi` → Settings → Variables and Secrets → Production 中核对并设置以下纯文本环境变量（全部为整数美分）：

| 变量名 | 默认值 / 要求 | 说明 |
| --- | --- | --- |
| `AI_BUDGET_DAILY_CENTS` | 可选，默认 `200` | 每个 UTC 自然日在线生成总预算上限（200 美分 = $2.00/UTC 日；设为 `0` 即停用生成） |
| `AI_BUDGET_MONTHLY_CENTS` | 可选，默认 `3000` | 每个 UTC 自然月在线生成总预算上限（3000 美分 = $30.00/UTC 月；设为 `0` 即停用生成） |
| `AI_MODEL_INPUT_CENTS_PER_M` | **必填正整数，无默认** | 输入单价（美分 / 1M tokens；**上线前必须对照当前 `LLM_MODEL` 官方计价表核价并显式配置**） |
| `AI_MODEL_OUTPUT_CENTS_PER_M` | **必填正整数，无默认** | 输出单价（美分 / 1M tokens；**上线前必须对照当前 `LLM_MODEL` 官方计价表核价并显式配置**） |

> [!IMPORTANT]
> 代码不再提供任何静默默认单价。`AI_MODEL_INPUT_CENTS_PER_M` 或 `AI_MODEL_OUTPUT_CENTS_PER_M` 缺失、为空、`0`、负数或非整数时，`budgetConfigStatus` 为未配置（`configured: false`），所有生成入口一律 fail-closed 返回 `503 budget_unavailable`。**上线前及每次切换/升级 `LLM_MODEL` 或 `LLM_ENDPOINT` 时，必须把 `LLM_ENDPOINT`、`LLM_MODEL` 与 `AI_MODEL_INPUT_CENTS_PER_M` / `AI_MODEL_OUTPUT_CENTS_PER_M` 绑定到同一份已核定的供应商官方价目（如有疑问宁高勿低），不得把未核对价目的端点或模型投入生产。**

上线前必须由维护者人工核对并确认以下两项核心计费假设在当前选定供应商与模型上成立（若不成立，需先收紧参数或更换供应商/模型再上线）：
1. **输入上界假设**：Worker 按 `输入上界 = 序列化请求 JSON UTF-8 字节数 + 64` 估算最大输入 token 数，并对序列化请求 JSON 实施 `512 KiB`（`524,288` 字节）硬上限（`413 request_too_large` / `context_limit`）。上线前需确认所选模型的分词倍率不会使实际计费输入 token 超过“请求 JSON UTF-8 字节数 + 64”。
2. **输出上界假设**：Worker 每次调用均显式传入正整数 `body.max_tokens` 并以其作为最大计费输出 token 上界。上线前需确认所选上游供应商与模型严格按 `max_tokens` 限制**全部计费输出**（含推理/思考 reasoning/thinking tokens 等，且无未计入 `max_tokens` 的额外按输出费率计费项）。

预算执行与封顶规则说明：
- **可验证费用上界预占与 D1 同键原子占用**：每次调用上游模型前校验 `body.max_tokens` 为正整数且完整请求体 JSON 不超过 `512 KiB` UTF-8 字节，并按上述最保守上界（`输入上界 = 完整请求 JSON UTF-8 字节数 + 64 帧开销`，`输出上界 = body.max_tokens`）计算整数美分 `reserved_cents`，在单个 D1 `batch()` 事务内同时更新 `day:YYYY-MM-DD`、`month:YYYY-MM`（由 `CHECK (spent_cents + reserved_cents <= cap_cents)` 强制原子回滚）并向 `ai_budget_reservations` 写入带 `reservation_id` 与 `task_key` 的记录（`status='reserved'`、`reconcile_pending=0`）。`ai_budget_reservations` 上的部分唯一索引 `ai_budget_reservations_active_task_key`（覆盖 `task_key IS NOT NULL AND (status IN ('reserved', 'settle_unknown') OR reconcile_pending = 1)`）与双窗口预留处于同一原子事务中，**同时成功或同时失败**——同一 `task_key` 并发请求只有 1 次成功，其余返回 `409`（`in_progress` 或 `budget_reconcile_pending`），零预留、零模型调用。进入元数据抓取与重试间隙前还会在 D1 `ai_task_locks` 抢占进行中短租约（`status='running'`）。
- **封顶结算与两段式显式解锁**：上游返回后在 D1 `batch()` 结算事务内按 `reservation_id` 从 `reserved` 转换到 `settled`，并**先保持 `reconcile_pending = 1`**（继续留在部分唯一索引 `ai_budget_reservations_active_task_key` 中）；Worker 确认 `batch()` 提交回执成功后，再按 `reservation_id` 显式执行解锁 SQL 将 `reconcile_pending` 清为 `0`（同时原子守卫校验日/月窗口存在且 `reserved_cents` 充足，否则整批触发 `CHECK` 约束错误回滚）。若按 `usage` 计算的费用意外高于 `reserved_cents`，账本严格按 `reserved_cents` 封顶记账，同时将 `ai_budget_ledger.anomaly_count + 1`、`ai_budget_reservations.capped_excess = 1` 并记固定警告日志，确保 `spent_cents + reserved_cents <= cap_cents` 永不被突破。若在调用上游模型前因前置校验/尝试限流退出，Worker 通过 `releaseAIBudget` 提交零费用释放事务（先写入 `status='released'`、`actual_cents=0`、`reconcile_pending=1`），并在确认回执成功后显式将 `reconcile_pending` 清为 `0`；若释放回执丢失或解锁失败，记录停留在 `released, reconcile_pending=1` 持续阻塞同键重试，由第 6 节情形 C 人工核实解锁。
- **D1 强一致待对账阻塞（不自动到期、不依赖 KV 一致性）**：任务状态查询（`GET`）与生成准入（`POST`）**全部以 D1 强一致状态为准**，读取 D1 出错时一律 fail-closed（`503 budget_unavailable` / `canGenerate: false`），不再依赖 `QL_KV` 锁的写入成败或最终一致性。无论发生哪种结算/释放未知或异常中断——① D1 结算或释放写失败/超时/前置条件不满足回滚（记录仍为 `reserved` 或被标记为 `status='settle_unknown', reconcile_pending=1`）；② **D1 结算或零费用释放事务已提交为 `status='settled'` 或 `status='released'` 但回执丢失 / 显式解锁失败**（事务提交时即保留 `reconcile_pending=1`，不依赖事后补标也能持续占用部分唯一索引）；③ **Worker 在调用模型后异常中止未及执行结算或补标**（由于调用前已在 D1 原子写入 `task_key` 且 `status='reserved'`，当 `ai_task_locks` 短租约过期或缺失后，该未完结记录会自然留在 `ai_budget_reservations` 与部分唯一索引中）——该 `task_key` 均持续处于待对账锁定态：未命中缓存的 `GET` 返回 `canGenerate: false` 与中文原因，`POST` 返回 `409 budget_reconcile_pending`（`canGenerate: false`，附带 `reservationId` 便于反查），不扣读者额度、不新建预留、不调用模型；已有缓存命中（`found: true`）仍正常只读返回。`QL_KV` 中的 `ai:reconcile:<kvKey>`（如有写入）**仅作可选只读诊断提示**（无 TTL），既不参与准入或解锁判定，也不能靠删 KV 解锁。**到期策略：不设自动到期，必须由维护者完成人工对账并在 D1 核销释放后才解除阻塞。**

现有 KV 限流（`DAILY_CAP`、`IP_CAP`、`MODEL_CALL_CAP`）继续作为辅助软限流保留，不替代 D1 硬上限。

## 4. 第三步：创建 Cloudflare Access 应用与允许列表

1. 进入 Cloudflare Zero Trust → Access → Applications → Add an application → **Self-hosted**。
2. 应用保护路径建议覆盖需要维护者/授权读者登录的交互入口或指定路由（例如受保护的 `/api/ql`、`/api/ai` 生成路径或按站点策略配置；注意：若对 `/api/*` 直接开启 Access 拦截，**必须**放行 `GET` 缓存读取与静态资源，避免匿名读者无法读取已存 AI 结果；或者由前端/登录入口携带 `cf-access-jwt-assertion` 请求头，由 Worker 自行区分 `GET` 缓存放行与 `POST` 未命中强制鉴权）。
3. 创建 Access Policy：
   - Action：`Allow`
   - Include：仅允许授权邮箱（Emails / Emails ending in 等明确规则）
   - 与下方 `ACCESS_ALLOWED_EMAILS` 保持最小权限一致。
4. 在 `dryz-xinzhi` → Settings → Variables and Secrets → Production 添加以下环境变量（均不含真实值进仓库）：
   - `ACCESS_TEAM_DOMAIN`：Zero Trust 团队域名（如 `<team>.cloudflareaccess.com` 或 `https://<team>.cloudflareaccess.com`）
   - `ACCESS_AUD`：在 Access 应用 Overview 页复制的 **Application Audience (AUD) Tag**
   - `ACCESS_ALLOWED_EMAILS`：允许触发生成的邮箱列表（逗号、分号或空白分隔；留空则全员拒绝）
5. 保存环境变量与绑定后，触发一次 `dryz-xinzhi` 的 Production 重新部署使其生效。

## 5. 灰度验证（Canary）

1. **匿名读者验证（未带 Access JWT）**：
   - `GET /api/ai?task=status` 返回 `200`，包含 `"authRequired":true,"accessConfigured":true,"budgetConfigured":true,"authenticated":false,"canGenerate":false`。
   - 对已缓存文献执行 `GET /api/ql?k=...` 与 `GET /api/ai?task=study&k=...`，确认返回 `200` 且内容完整。
   - 对未缓存文献执行 `POST /api/ql` 或 `POST /api/ai`，确认返回 `403 {"ok":false,"error":"login_required"}`；即使伪造 `cf-access-authenticated-user-email`、Cookie `xz_maintainer=1` 或 `?maintainer=1` 仍返回 `403`。
2. **未授权邮箱验证**：
   - 使用未列入 `ACCESS_ALLOWED_EMAILS` 但通过 Access 登录的账号请求未缓存 `POST /api/ai`，确认返回 `403 {"ok":false,"error":"access_denied"}`。
3. **授权白名单小流量验证**：
   - 先临时把 `AI_BUDGET_DAILY_CENTS` 设为较小测试值（如 `10` 美分），用白名单邮箱通过 Access 登录。
   - 确认 `GET /api/ai?task=status` 返回 `"authenticated":true,"canGenerate":true`。
   - 对单篇公开摘要触发一次 `POST /api/ai`（如 `title` 或 `translate`），确认返回 `200`，并查询 D1 `ai_budget_ledger` 与 `ai_budget_reservations` 核实 `spent_cents > 0`、`reserved_cents = 0`、对应预留记录为 `status = 'settled'` 且 `reconcile_pending = 0`。
   - 验证完成后将 `AI_BUDGET_DAILY_CENTS` 恢复为目标值（如 `200`）。

## 6. 结算未知与异常中止的 D1 离线对账、人工核销与释放

当上游调用后 D1 结算遇到网络中断、超时、提交后回执丢失或显式解锁失败（客户端收到 `503 budget_settlement_unknown`），模型调用前零费用释放已提交但回执丢失/解锁失败，或 Worker 在调用模型后异常中止未及执行结算（此时虽不一定来得及向 KV 或 D1 补写失败状态，但调用前已通过原子 `batch()` 将 `task_key` 以 `status = 'reserved'` 写入 D1；一旦 `ai_task_locks` 短租约过期或缺失，该未完结记录会自然留在 `ai_budget_reservations` 中持续阻塞后续同键付费生成，返回 `409 budget_reconcile_pending` 与 `reservationId`），D1 中会出现以下**三类待核销状态**（均被部分唯一索引 `ai_budget_reservations_active_task_key` 锁定，且**不再依赖 `QL_KV` 锁作为准入真源**；`QL_KV` 中的 `ai:reconcile:<kvKey>` 如有保留也**仅作只读诊断提示**，真正的阻塞与释放全部在 D1 完成）：

- **情形 A：未完结预留滞留（`status IN ('reserved', 'settle_unknown')`）**
  - 结算或释放批处理未提交/回滚（仍为 `reserved`，或已被 `markAIReconcilePending` 标为 `status = 'settle_unknown', reconcile_pending = 1`），以及 Worker 在调用模型后异常中止（仍为 `status = 'reserved'`）。
  - 对应记录持续占用日/月账本 `ai_budget_ledger.reserved_cents` 及该 `task_key` 的部分唯一索引。
- **情形 B：已提交结算但回执丢失 / 解锁失败（`status = 'settled' AND reconcile_pending = 1`）**
  - D1 结算事务已实际完成（`ai_budget_ledger.spent_cents` 已入账且 `reserved_cents` 已释放，`status` 已为 `'settled'`），但因回执丢失或随后的显式解锁失败，记录仍停留在 `reconcile_pending = 1`。
  - 因为部分唯一索引同时包含 `reconcile_pending = 1`，仅查 `status = 'reserved'` 会漏掉该情况；此时**不得重复扣减账本 `reserved_cents`**，只需核实后按 `reservation_id` 把 `reconcile_pending` 清零。
- **情形 C：已提交零费用释放但回执丢失 / 解锁失败（`status = 'released' AND reconcile_pending = 1`）**
  - 模型调用前的零费用释放（`releaseAIBudget`）已在 D1 提交（`status = 'released'`、`actual_cents = 0`，日窗口与月窗口的 `reserved_cents` 均已释放），但回执丢失或随后的显式解锁失败，导致 `reconcile_pending` 仍为 `1` 并持续留在部分唯一索引中阻塞同键生成。
  - 此时**禁止再次扣减账本 `ai_budget_ledger`**，必须先通过只读查询核实 `status = 'released'`、`actual_cents = 0` 且日/月窗口 `reserved_cents` 已释放，再仅按 `reservation_id` 将 `reconcile_pending` 清零。

> [!IMPORTANT]
> **到期策略说明（强烈建议不自动到期）**：当前实现**不设任何自动到期 TTL**，`ai_budget_reservations` 中的未完结或 `reconcile_pending = 1` 记录（以及可选的 `QL_KV` 只读提示）均**不会随时间自动失效**，必须由维护者人工对账核销后才释放 `task_key`。原因：若设置自动到期或无人核验的定期清理窗口，在供应商是否实际扣费尚未查明之前，同一 `task_key` 会被放行二次付费，可能引发重复计费或突破核定预算上界。**因此不建议引入自动到期**；若未来出于运维取舍确实要增加“人工兜底清理窗口”，也必须将其视为高风险特例——至少远大于供应商账单延迟（例如 >7 天）并先保守按 `actual_cents = reserved_cents` 计入已消耗，严禁无条件清零释放。

对账与核销/释放步骤如下（**以下所有 `wrangler d1` 与 `wrangler kv` 命令均必须带 `--remote`**，避免 Wrangler 4 默认操作本地模拟器）：

1. **以 D1 为准巡检全部未完结与待对账记录**：
   - 查询全部正在阻塞准入的预留记录（同时覆盖 `reserved`、`settle_unknown`，以及 `settled`/`released` 但 `reconcile_pending = 1`；若仅排查已脱离 `ai_task_locks` 短租约的异常滞留，可结合 `created_at` 与当前 UTC 毫秒比较，例如超过 5 分钟）：
     ```sh
     wrangler d1 execute <database-name> --remote --command "SELECT reservation_id, task_key, day_key, month_key, reserved_cents, actual_cents, status, reconcile_pending, capped_excess, created_at, updated_at, settled_at FROM ai_budget_reservations WHERE status IN ('reserved', 'settle_unknown') OR reconcile_pending = 1 ORDER BY created_at ASC;"
     ```
   - 核查日/月账本汇总是否有悬挂预留或异常封顶：
     ```sh
     wrangler d1 execute <database-name> --remote --command "SELECT window_key, cap_cents, spent_cents, reserved_cents, anomaly_count, updated_at FROM ai_budget_ledger WHERE reserved_cents > 0 OR anomaly_count > 0 ORDER BY updated_at DESC;"
     ```
   - （可选）若维护者手里拿到了客户端报错中的 `reservationId` 或想核对当前 `ai_task_locks` 短租约状态：
     ```sh
     wrangler d1 execute <database-name> --remote --command "SELECT reservation_id, task_key, day_key, month_key, reserved_cents, actual_cents, status, reconcile_pending, capped_excess, created_at, updated_at, settled_at FROM ai_budget_reservations WHERE reservation_id = '<rid>';"
     wrangler d1 execute <database-name> --remote --command "SELECT task_key, owner, status, deadline, created_at, updated_at FROM ai_task_locks ORDER BY updated_at DESC;"
     ```
   - （可选只读提示）如需查看 `QL_KV` 中残留的辅助提示 `ai:reconcile:<kvKey>`，命令必须加 `--remote`（仅作参考，不能代替上面 D1 查询）：
     ```sh
     wrangler kv key list --namespace-id <QL_KV_ID> --remote --prefix "ai:reconcile:"
     wrangler kv key get --namespace-id <QL_KV_ID> --remote "ai:reconcile:<kvKey>"
     ```

2. **对照核实真实消耗（情形 A 适用；情形 B 直接核对第 1 步查出的 `actual_cents` 与账本；情形 C 核对 `status = 'released'`、`actual_cents = 0` 与双窗口已释放）**：
   - 情形 A：结合模型提供商后台账单/请求日志、`QL_KV` 目标缓存 `<kvKey>` 是否已写入以及 `ai:runtime:last-diagnostic:v1` 时间戳，确认该笔调用是否真实发生及实际花费（`actual_cents` 必须满足 `0 <= actual_cents <= reserved_cents`）。
     - 若无法确认提供商是否扣费，**保守按 `actual_cents = reserved_cents` 核销为 `settled`**（宁多勿少，守住硬上限）。
     - 仅当明确确认提供商从未收到请求或零扣费时，才可核销为 `released`（`actual_cents = 0`）。
   - 情形 B / C：核实状态已分别为 `'settled'` 或 `'released'`（情形 C 须确认 `actual_cents = 0` 且日/月窗口 `reserved_cents` 已释放），不得再走情形 A 扣减账本。

3. **在 D1 人工核销并释放锁定**：
   - **情形 A-1（`status IN ('reserved', 'settle_unknown')`，确认已发生费用或保守封顶，原子核销为 `settled`）**：写入 `reconcile.sql`（替换 `<rid>`、`<day_key>`、`<month_key>`、`<reserved_cents>`、`<actual_cents>`、`<now_ms>`）。开头的守卫 `INSERT ... SELECT '__guard_invalid__', ... WHERE NOT (...)` 会在任意前置条件不满足时（例如 `actual_cents` 越界、预留行状态/参数不匹配、日或月窗口缺失、任一窗口 `reserved_cents` 不足或结算后超出 `cap_cents`）直接触发 `CHECK constraint failed` 报错并回滚整批，**不改日账、不改月账、不把明细改为 `settled`、也不解锁**：
     ```sql
     INSERT INTO ai_budget_ledger (window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at, anomaly_count)
     SELECT '__guard_invalid__', 'invalid', -1, 0, 0, 0, 0
     WHERE NOT (
       <actual_cents> >= 0 AND <actual_cents> <= <reserved_cents>
       AND EXISTS (
         SELECT 1 FROM ai_budget_reservations r
         WHERE r.reservation_id = '<rid>'
           AND r.status IN ('reserved', 'settle_unknown')
           AND r.day_key = '<day_key>' AND r.month_key = '<month_key>' AND r.reserved_cents = <reserved_cents>
       )
       AND EXISTS (
         SELECT 1 FROM ai_budget_ledger d
         WHERE d.window_key = '<day_key>'
           AND d.window_type = 'day'
           AND d.reserved_cents >= <reserved_cents>
           AND d.spent_cents + d.reserved_cents - <reserved_cents> + <actual_cents> <= d.cap_cents
       )
       AND EXISTS (
         SELECT 1 FROM ai_budget_ledger m
         WHERE m.window_key = '<month_key>'
           AND m.window_type = 'month'
           AND m.reserved_cents >= <reserved_cents>
           AND m.spent_cents + m.reserved_cents - <reserved_cents> + <actual_cents> <= m.cap_cents
       )
     );

     UPDATE ai_budget_ledger
     SET reserved_cents = reserved_cents - <reserved_cents>,
         spent_cents = spent_cents + <actual_cents>,
         updated_at = <now_ms>
     WHERE window_key = '<day_key>'
       AND reserved_cents >= <reserved_cents>
       AND EXISTS (
         SELECT 1 FROM ai_budget_reservations r
         WHERE r.reservation_id = '<rid>'
           AND r.status IN ('reserved', 'settle_unknown')
           AND r.day_key = '<day_key>' AND r.month_key = '<month_key>' AND r.reserved_cents = <reserved_cents>
       );

     UPDATE ai_budget_ledger
     SET reserved_cents = reserved_cents - <reserved_cents>,
         spent_cents = spent_cents + <actual_cents>,
         updated_at = <now_ms>
     WHERE window_key = '<month_key>'
       AND reserved_cents >= <reserved_cents>
       AND EXISTS (
         SELECT 1 FROM ai_budget_reservations r
         WHERE r.reservation_id = '<rid>'
           AND r.status IN ('reserved', 'settle_unknown')
           AND r.day_key = '<day_key>' AND r.month_key = '<month_key>' AND r.reserved_cents = <reserved_cents>
       );

     UPDATE ai_budget_reservations
     SET status = 'settled',
         actual_cents = <actual_cents>,
         reconcile_pending = 0,
         updated_at = <now_ms>,
         settled_at = <now_ms>
     WHERE reservation_id = '<rid>'
       AND status IN ('reserved', 'settle_unknown')
       AND day_key = '<day_key>' AND month_key = '<month_key>' AND reserved_cents = <reserved_cents>;
     ```
     执行：
     ```sh
     wrangler d1 execute <database-name> --remote --file reconcile.sql
     ```
     > [!NOTE]
     > Wrangler 4 的 `wrangler d1 execute --remote --file` 仅返回整次导入的汇总状态，不返回三条 `UPDATE` 各自独立的 `meta.changes`，因此**不能**通过 `--file` 输出逐条核对 `changes = 1`；若任意前置条件不满足，守卫语句会直接以 `CHECK` 约束错误终止整批。执行后必须按本步末尾的**远程只读复核查询**逐项验收。
   - **情形 A-2（`status IN ('reserved', 'settle_unknown')`，明确确认未触发上游扣费，原子释放为 `released`）**：将以下 SQL 写入 `reconcile.sql` 后通过 `wrangler d1 execute <database-name> --remote --file reconcile.sql` 执行（同样由开头 `INSERT ... SELECT '__guard_invalid__'` 守卫保证月窗口缺失或预留余额不足时整笔直接失败回滚）：
     ```sql
     INSERT INTO ai_budget_ledger (window_key, window_type, cap_cents, spent_cents, reserved_cents, updated_at, anomaly_count)
     SELECT '__guard_invalid__', 'invalid', -1, 0, 0, 0, 0
     WHERE NOT (
       EXISTS (
         SELECT 1 FROM ai_budget_reservations r
         WHERE r.reservation_id = '<rid>'
           AND r.status IN ('reserved', 'settle_unknown')
           AND r.day_key = '<day_key>' AND r.month_key = '<month_key>' AND r.reserved_cents = <reserved_cents>
       )
       AND EXISTS (
         SELECT 1 FROM ai_budget_ledger d
         WHERE d.window_key = '<day_key>'
           AND d.window_type = 'day'
           AND d.reserved_cents >= <reserved_cents>
       )
       AND EXISTS (
         SELECT 1 FROM ai_budget_ledger m
         WHERE m.window_key = '<month_key>'
           AND m.window_type = 'month'
           AND m.reserved_cents >= <reserved_cents>
       )
     );

     UPDATE ai_budget_ledger
     SET reserved_cents = reserved_cents - <reserved_cents>,
         updated_at = <now_ms>
     WHERE window_key = '<day_key>'
       AND reserved_cents >= <reserved_cents>
       AND EXISTS (
         SELECT 1 FROM ai_budget_reservations r
         WHERE r.reservation_id = '<rid>'
           AND r.status IN ('reserved', 'settle_unknown')
           AND r.day_key = '<day_key>' AND r.month_key = '<month_key>' AND r.reserved_cents = <reserved_cents>
       );

     UPDATE ai_budget_ledger
     SET reserved_cents = reserved_cents - <reserved_cents>,
         updated_at = <now_ms>
     WHERE window_key = '<month_key>'
       AND reserved_cents >= <reserved_cents>
       AND EXISTS (
         SELECT 1 FROM ai_budget_reservations r
         WHERE r.reservation_id = '<rid>'
           AND r.status IN ('reserved', 'settle_unknown')
           AND r.day_key = '<day_key>' AND r.month_key = '<month_key>' AND r.reserved_cents = <reserved_cents>
       );

     UPDATE ai_budget_reservations
     SET status = 'released',
         actual_cents = 0,
         reconcile_pending = 0,
         updated_at = <now_ms>,
         settled_at = <now_ms>
     WHERE reservation_id = '<rid>'
       AND status IN ('reserved', 'settle_unknown')
       AND day_key = '<day_key>' AND month_key = '<month_key>' AND reserved_cents = <reserved_cents>;
     ```
   - **情形 B（`status = 'settled' AND reconcile_pending = 1`，即 D1 已提交结算但回执丢失/解锁失败）**：核对 `actual_cents` 与 `ai_budget_ledger.spent_cents` 无误后，**禁止再次修改 `ai_budget_ledger`**，仅按 `reservation_id` 清零 `reconcile_pending`：
     ```sh
     wrangler d1 execute <database-name> --remote --command "UPDATE ai_budget_reservations SET reconcile_pending = 0, updated_at = <now_ms> WHERE reservation_id = '<rid>' AND status = 'settled' AND reconcile_pending = 1;"
     ```
   - **情形 C（`status = 'released' AND reconcile_pending = 1`，即模型调用前零费用释放已提交但回执丢失/解锁失败）**：
     1. 先执行只读查询核实该笔记录为 `status = 'released'`、`actual_cents = 0`、`reconcile_pending = 1`，且日窗口与月窗口的 `reserved_cents` 都已释放（与同窗口剩余未完结预留之和一致）：
        ```sh
        wrangler d1 execute <database-name> --remote --command "SELECT reservation_id, task_key, day_key, month_key, reserved_cents, actual_cents, status, reconcile_pending, updated_at, settled_at FROM ai_budget_reservations WHERE reservation_id = '<rid>';"
        wrangler d1 execute <database-name> --remote --command "SELECT window_key, window_type, cap_cents, spent_cents, reserved_cents, anomaly_count, updated_at FROM ai_budget_ledger WHERE window_key IN ('<day_key>', '<month_key>') ORDER BY window_type;"
        wrangler d1 execute <database-name> --remote --command "SELECT COALESCE(SUM(CASE WHEN day_key = '<day_key>' THEN reserved_cents ELSE 0 END), 0) AS day_active_reserved, COALESCE(SUM(CASE WHEN month_key = '<month_key>' THEN reserved_cents ELSE 0 END), 0) AS month_active_reserved FROM ai_budget_reservations WHERE status IN ('reserved', 'settle_unknown');"
        ```
     2. 确认无误后，**禁止再次扣减账本 `ai_budget_ledger`**，仅按 `reservation_id` 清除 `reconcile_pending = 0`（并更新 `updated_at`）：
        ```sh
        wrangler d1 execute <database-name> --remote --command "UPDATE ai_budget_reservations SET reconcile_pending = 0, updated_at = <now_ms> WHERE reservation_id = '<rid>' AND status = 'released' AND actual_cents = 0 AND reconcile_pending = 1;"
        ```
   - **核销/解锁后的远程只读复核查询（情形 A-1 / A-2 / B / C 均必须逐条执行验收）**：
     1. 核对预留明细的 `status`、`actual_cents`、`reconcile_pending`（`settled` 或 `released`，且 `reconcile_pending = 0`）：
        ```sh
        wrangler d1 execute <database-name> --remote --command "SELECT reservation_id, task_key, day_key, month_key, reserved_cents, actual_cents, status, reconcile_pending, updated_at, settled_at FROM ai_budget_reservations WHERE reservation_id = '<rid>';"
        ```
     2. 核对日窗口与月窗口账本的 `spent_cents` 与 `reserved_cents`（均与核销前后的预期变化一致，且 `reserved_cents` 与剩余 `reserved`/`settle_unknown` 预留之和吻合）：
        ```sh
        wrangler d1 execute <database-name> --remote --command "SELECT window_key, window_type, cap_cents, spent_cents, reserved_cents, anomaly_count, updated_at FROM ai_budget_ledger WHERE window_key IN ('<day_key>', '<month_key>') ORDER BY window_type;"
        wrangler d1 execute <database-name> --remote --command "SELECT COALESCE(SUM(CASE WHEN day_key = '<day_key>' THEN reserved_cents ELSE 0 END), 0) AS day_active_reserved, COALESCE(SUM(CASE WHEN month_key = '<month_key>' THEN reserved_cents ELSE 0 END), 0) AS month_active_reserved FROM ai_budget_reservations WHERE status IN ('reserved', 'settle_unknown');"
        ```
     3. 核对部分唯一索引 `ai_budget_reservations_active_task_key` 占用是否已释放（预期返回 **0 行**）：
        ```sh
        wrangler d1 execute <database-name> --remote --command "SELECT reservation_id, task_key, status, reconcile_pending FROM ai_budget_reservations WHERE (task_key = '<task_key>' OR reservation_id = '<rid>') AND task_key IS NOT NULL AND (status IN ('reserved', 'settle_unknown') OR reconcile_pending = 1);"
        ```
   - 以上任一路径在 D1 完成提交并复核通过后，该条记录退出部分唯一索引 `ai_budget_reservations_active_task_key`（且若存在残留的过期 `ai_task_locks` 租约不会再阻塞），该 `task_key` **在 D1 中即恢复可生成状态**。

4. **（可选）清理 `QL_KV` 只读提示键**：
   - D1 核销完成并确认无误后，如之前有写入可选提示键 `ai:reconcile:<kvKey>`，可顺手清理（注意：**仅删 KV 不改 D1 不会解除阻塞；删 KV 本身也不触发或决定恢复**）：
     ```sh
     wrangler kv key delete --namespace-id <QL_KV_ID> --remote "ai:reconcile:<kvKey>"
     ```

## 7. 回滚方案

- **紧急停生成（无需重新部署）**：在 Production 环境变量将 `AI_ENABLED` 设为 `off`，或清空 `ACCESS_ALLOWED_EMAILS`，或将 `AI_BUDGET_DAILY_CENTS` 设为 `0`。已存 KV 缓存与静态页面继续正常提供只读服务。
- **回滚代码版本**：通过 Cloudflare Pages 部署历史回滚到上一个已验证版本，或回退 Git 提交后走 `daily.yml` 发布；回滚代码不会删除 `ai_budget_ledger` / `ai_budget_reservations` 表或已有 `QL_KV` 缓存。

## 8. 批处理任务作用域说明（不受本 Worker 预算约束）

以下 GitHub Actions 后台批处理脚本在 GitHub Runner 上直接读取仓库级 Secrets（`XINZHI_LLM_*`）与 state 检查点运行，**不经过** Cloudflare Pages Worker，因此**不受**本方案的 Cloudflare Access 登录态与 D1 `AI_BUDGET_DB` 预算限制：

- `scripts/week_precompute.py`
- `scripts/translate_titles.py`
- `scripts/daily_fulltext.py`
- `scripts/generate_quicklooks.py`

批处理自身的成本与额度继续由各自的 state 预算账本及仓库变量（如 `XINZHI_WEEK_MAX_CALLS`、`XINZHI_DEEP_READING_TARGET`）独立控制。

## 9. 已知限制与维护说明：同一论文按 PMID 与仅 DOI 标识不共享任务键

- **现象与原因**：Worker 通过 `normKey(pmid, doi)` 生成单篇文献标识——只要请求携带了合法 `pmid`，即生成 `pmid:<pmid>`；只有未带 `pmid` 且仅提供 `doi` 时，才生成 `doi:<小写 doi>`。因此同一篇论文在不同入口分别以 PMID 和仅 DOI 发起同一任务时，生成的 `task_key`（及 `kvKey`）不同：
  - `quicklook`：`ql:pmid:<pmid>` vs `ql:doi:<doi>`
  - `translate`：`tr:v2:pmid:<pmid>` vs `tr:v2:doi:<doi>`
  - `title`：`tt:pmid:<pmid>` vs `tt:doi:<doi>`
  - `study`：`study:v1:pmid:<pmid>` vs `study:v1:doi:<doi>`
  - `brief` / `compare`：组合键基于排序后的 `pmid:...` / `doi:...` 列表计算哈希，同一篇论文若一侧用 `pmid:...`、另一侧仅用 `doi:...` 参与组合，也会落到不同的哈希键。
- **影响边界**：D1 部分唯一索引 `ai_budget_reservations_active_task_key` 与进行中短租约 `ai_task_locks` 均按 `task_key` 精确互斥，**不会跨 `pmid:...` 与 `doi:...` 共享同一占用锁或待对账锁**。也就是说，若同一篇论文先在带 PMID 的入口触发待对账锁（`pmid:...`），随后又从仅带 DOI 的入口发起请求（`doi:...`），两把键互不阻塞，仍可能各自独立占用与生成。
- **维护与排查建议**：
  1. 在对账或人工停用某篇已知同时存在 PMID 与 DOI 的文献生成时，需在 D1 中同时按两类键名模式排查（例如 `WHERE task_key LIKE '%pmid:<pmid>%' OR task_key LIKE '%doi:<小写doi>%'`），避免只检查其中一个标识而漏掉另一侧的未完结预留或 `reconcile_pending = 1` 记录。
  2. 如需彻底消除跨标识重复付费，需在后续迭代中于 `normKey` / `kvKey` 生成前将论文标识统一映射为单一规范键（例如优先解析并统一到权威 PMID 或统一规范键）；当前版本以本节所述为已知限制。
