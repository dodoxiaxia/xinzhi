# 上线清单：AI 生成实名权限（Cloudflare Access）与 D1 预算硬上限

本清单记录代码合并后，维护者在 Cloudflare 控制台与命令行手工生效所需的全部步骤。**任何实际域名、团队标识、AUD、邮箱白名单、D1 数据库 ID 或密钥均不写入仓库。**

## 1. 手工步骤完成前的系统行为（安全默认状态）

当代码已部署到 Cloudflare Pages、但下方 Cloudflare Access 与 D1 配置尚未全部应用时：

- **只读缓存完整保留**：匿名读者对已有 AI 缓存的 `GET /api/ql`、`GET /api/ai`（`quicklook`、`translate`、`title`、`brief`、`study`、`compare`）及 `POST` 缓存命中（含 `compare` 的单篇缓存组装 `cache-assembly`）均正常返回 `200`，前端展示与静态阅读不受影响。
- **生成路径 fail-closed**：所有未命中缓存、即将触发摘要抓取或大模型调用的 `POST /api/ql` 与 `POST /api/ai` 请求一律拒绝（`403 login_required` / `503 budget_unavailable`），不会发起外部元数据抓取，不会调用大模型，也不会退回 KV 放行。
- **`status` 报告**：`GET /api/ai?task=status` 集中返回当前请求态 `canGenerate`（对匿名请求返回 `authRequired: true`、`canGenerate: false`，以及 `accessConfigured` / `budgetConfigured` / `authenticated` / `budgetExhausted` 的布尔状态，不泄露配置值或金额）。

## 2. 第一步：执行 D1 预算表 DDL 并绑定 `AI_BUDGET_DB`

1. 确认使用的 D1 数据库（可复用与 `LIBRARY_DB` 相同的 D1 实例，新建独立表 `ai_budget_ledger` 与 `ai_budget_reservations`，与 `kv_mirror` 互不干扰；也可单独新建 D1 库）。
   - 若该库此前曾按早期草案建过不含 `anomaly_count` 或不含 `CHECK` 约束的旧版 `ai_budget_ledger`（尚未正式上线记账），请先备份/清理旧表后重新执行 `d1/ai_budget.sql`。
2. 在本地使用已授权的 Wrangler 手工执行幂等 DDL：
   ```sh
   wrangler d1 execute <database-name> --remote --file d1/ai_budget.sql
   ```
3. 验证表已创建：
   ```sh
   wrangler d1 execute <database-name> --remote --command "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('ai_budget_ledger', 'ai_budget_reservations');"
   ```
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
- **可验证费用上界预占**：每次调用上游模型前校验 `body.max_tokens` 为正整数且完整请求体 JSON 不超过 `512 KiB` UTF-8 字节，并按上述最保守上界（`输入上界 = 完整请求 JSON UTF-8 字节数 + 64 帧开销`，`输出上界 = body.max_tokens`）计算整数美分 `reserved_cents`，在单个 D1 `batch()` 事务内同时更新 `day:YYYY-MM-DD`、`month:YYYY-MM`（由 `CHECK (spent_cents + reserved_cents <= cap_cents)` 强制原子回滚）并写入 `ai_budget_reservations`（`status='reserved'`）。
- **封顶结算与异常计数**：上游返回后仅允许按 `reservation_id` 从 `reserved` 一次性转换到 `settled`；若按 `usage` 计算的费用意外高于 `reserved_cents`，账本严格按 `reserved_cents` 封顶记账，同时将 `ai_budget_ledger.anomaly_count + 1`、`ai_budget_reservations.capped_excess = 1` 并记固定警告日志，确保 `spent_cents + reserved_cents <= cap_cents` 永不被突破。
- **结算未知写入 24 小时待对账锁、严禁二次付费**：结算结果未知（返回 `503 {"ok":false,"error":"budget_settlement_unknown"}`）涵盖两种场景——① D1 写失败/超时/更新行数异常（预留仍为 `status='reserved'`）；② **D1 事务实际已提交成功为 `status='settled'`，但回执在网络/边界层丢失（Worker 未收到确认）**。无论哪种情况，Worker 均会为该任务缓存键 `kvKey` 在 `QL_KV` 写入 24 小时待对账锁（`ai:reconcile:<kvKey>`，TTL `86400` 秒）。锁有效期内（或直到人工核对后删除该 KV 锁）：同一 `kvKey` 的未命中缓存 `GET` 返回 `canGenerate: false` 与中文原因；同一 `kvKey` 的 `POST` 生成请求一律返回 `409 budget_reconcile_pending`（`canGenerate: false`），不扣读者额度、不新建 D1 预留、不调用模型；已有缓存命中（`found: true`）仍按原契约只读返回。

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
   - 对单篇公开摘要触发一次 `POST /api/ai`（如 `title` 或 `translate`），确认返回 `200`，并查询 D1 `ai_budget_ledger` 与 `ai_budget_reservations` 核实 `spent_cents > 0`、`reserved_cents = 0`、对应预留记录为 `status = 'settled'`。
   - 验证完成后将 `AI_BUDGET_DAILY_CENTS` 恢复为目标值（如 `200`）。

## 6. 结算未知（`reserved` 滞留与 `settled` 丢回执）的离线对账、人工核销与删锁

当上游调用后 D1 结算遇到网络中断、超时、提交后回执丢失或 Worker 异常中止（客户端收到 `503 budget_settlement_unknown`，同时 `QL_KV` 写入 24 小时待对账锁 `ai:reconcile:<kvKey>`，后续同一任务键返回 `409 budget_reconcile_pending`），D1 与 KV 中会出现以下**两种需要区分的对账情况**，因此**不能仅靠查询 `status='reserved'` 判断是否处于待对账状态**：

- **情况 1：D1 `status = 'reserved'` 滞留**（结算批处理未提交或失败）：对应预留仍停留在 `ai_budget_reservations.status = 'reserved'`，并持续占用日/月账本的 `reserved_cents`，同时存在 `QL_KV` 待对账锁 `ai:reconcile:<kvKey>`。
- **情况 2：D1 `status = 'settled'` 已提交但回执丢失**（D1 事务已实际完成结算、账本 `spent_cents` 已入账且 `reserved_cents` 已释放，但 Worker 未收到提交确认）：D1 中该笔预留已是 `status = 'settled'`（查 `status = 'reserved'` 会漏掉），但 `QL_KV` 中仍存在对应 `reservationId` 的待对账锁 `ai:reconcile:<kvKey>`。

对账与核销/解锁步骤如下：

1. **同时巡检滞留 `reserved` 记录与 `QL_KV` 待对账锁**：
   - 只读巡检超过 5 分钟仍处于 `reserved` 的记录（把 `<cutoff_ms>` 设为 `当前 UTC 毫秒 - 300000`）：
     ```sh
     wrangler d1 execute <database-name> --remote --command "SELECT reservation_id, day_key, month_key, reserved_cents, created_at, updated_at FROM ai_budget_reservations WHERE status = 'reserved' AND created_at < <cutoff_ms> ORDER BY created_at ASC;"
     ```
   - 同时核查账本汇总是否有悬挂预留或异常封顶：
     ```sh
     wrangler d1 execute <database-name> --remote --command "SELECT window_key, cap_cents, spent_cents, reserved_cents, anomaly_count, updated_at FROM ai_budget_ledger WHERE reserved_cents > 0 OR anomaly_count > 0 ORDER BY updated_at DESC;"
     ```
   - 巡检 `QL_KV` 中的待对账锁（前缀 `ai:reconcile:`），读取其中的 `reservationId` 与 `kvKey`：
     ```sh
     wrangler kv key list --namespace-id <QL_KV_ID> --prefix "ai:reconcile:"
     wrangler kv key get --namespace-id <QL_KV_ID> "ai:reconcile:<kvKey>"
     ```
   - 根据锁记录中的 `reservationId` 反查 D1：
     ```sh
     wrangler d1 execute <database-name> --remote --command "SELECT reservation_id, day_key, month_key, reserved_cents, actual_cents, status, capped_excess, created_at, updated_at, settled_at FROM ai_budget_reservations WHERE reservation_id = '<rid>';"
     ```
     - 若 `status = 'reserved'` → 属于**情况 1（滞留预留）**，按第 2–3 步完成 D1 核销后再执行第 4 步删锁。
     - 若 `status = 'settled'` → 属于**情况 2（提交后丢回执）**，确认 `actual_cents` 与账本 `spent_cents` 无误、且 `QL_KV` 中目标缓存 `<kvKey>` 是否已写入后，**无需再次改动 D1**，直接按第 4 步删除 KV 待对账锁即可（或等待 24 小时 TTL 自动失效）。

2. **对照核实真实消耗（情况 1 适用）**：
   - 结合模型提供商后台账单/请求日志、`QL_KV` 目标缓存是否已写入以及 `ai:runtime:last-diagnostic:v1` 时间戳，确认该笔调用是否真实发生及实际花费（`actual_cents` 必须满足 `0 <= actual_cents <= reserved_cents`）。
   - 若无法确认提供商是否扣费，**保守按 `actual_cents = reserved_cents` 核销为 `settled`**（宁多勿少，守住硬上限）。
   - 仅当明确确认提供商从未收到请求或零扣费时，才可核销为 `released`（`actual_cents = 0`）。
3. **以单文件事务方式人工核销 D1（情况 1 适用；三句放同一 `.sql` 文件通过 `--file` 一次提交）**：
   - **子情况 A：确认已发生费用，转为 `settled`**（替换 `<rid>`、`<day_key>`、`<month_key>`、`<reserved_cents>`、`<actual_cents>`、`<now_ms>`）：
     ```sql
     UPDATE ai_budget_ledger
     SET reserved_cents = reserved_cents - <reserved_cents>,
         spent_cents = spent_cents + <actual_cents>,
         updated_at = <now_ms>
     WHERE window_key = '<day_key>'
       AND reserved_cents >= <reserved_cents>
       AND EXISTS (
         SELECT 1 FROM ai_budget_reservations r
         WHERE r.reservation_id = '<rid>' AND r.status = 'reserved'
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
         WHERE r.reservation_id = '<rid>' AND r.status = 'reserved'
           AND r.day_key = '<day_key>' AND r.month_key = '<month_key>' AND r.reserved_cents = <reserved_cents>
       );

     UPDATE ai_budget_reservations
     SET status = 'settled', actual_cents = <actual_cents>, updated_at = <now_ms>, settled_at = <now_ms>
     WHERE reservation_id = '<rid>' AND status = 'reserved'
       AND day_key = '<day_key>' AND month_key = '<month_key>' AND reserved_cents = <reserved_cents>;
     ```
   - **子情况 B：确认未触发上游扣费，释放为 `released`**：将上方两句 `ai_budget_ledger` 中的 `spent_cents` 更新移除（只扣减 `reserved_cents = reserved_cents - <reserved_cents>`），并将第三句改为 `status = 'released', actual_cents = 0, updated_at = <now_ms>, settled_at = <now_ms>`，同样放进同一 `.sql` 文件用 `wrangler d1 execute <database-name> --remote --file reconcile.sql` 执行，并确认三句 `changes` 均为 `1`。
4. **人工删除 KV 待对账锁（情况 1 与情况 2 确认对账无误后执行）**：
   ```sh
   wrangler kv key delete --namespace-id <QL_KV_ID> "ai:reconcile:<kvKey>"
   ```
   删除后该 `<kvKey>` 立即恢复可查询/可生成状态；若暂不人工删除，锁会在写入满 24 小时（`86400` 秒）后自动过期。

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
