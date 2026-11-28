# 上线清单：全文 PDF 政策 B（Cloudflare Access 实名鉴权 + D1 按人审计）

本清单记录「全文 PDF 政策 B」代码合并后，维护者在 Cloudflare 控制台与命令行手工生效所需的全部步骤。**任何实际域名、团队标识、AUD、邮箱白名单、D1 数据库 ID、盐值或密钥均不写入仓库。**

## 1. 上线前现状与合并不配置时的线上行为

### 1.1 上线前线上现状（政策 A / 过渡期）

- 站内全文 PDF 采用共享口令（Secret `PDF_DOWNLOAD_PASSPHRASE`）校验，并曾可选启用 300 秒有效期的 `PDF_SIGNED_LINK` 签名短链（`link=1` / `t=`）。
- 公开构建向静态数据包 `LIBRARY.pdfIds` 写入可下载文献 ID，匿名访客在卡片、阅读面板与列表页可直接看到「下载 PDF」按钮并展开/跳转口令表单。

### 1.2 只合并不配置时的线上行为（安全默认状态）

当本轮代码已合并并部署到 Cloudflare Pages，但下方 D1 审计绑定、盐值与 Cloudflare Access 配置尚未全部完成时，系统默认 **fail-closed**：

- **公开页移除站内下载入口**：公开数据包 `LIBRARY.pdfIds` 固定为空数组 `[]`；匿名访客在首页、文献库、文献雷达与阅读面板中均不显示「下载 PDF」按钮、不显示「可下载/全文可下载」徽标，也不再提示输入全文口令，仅保留出版社 / DOI 官网链接（如 `官网原文 ↗`）与说明（「公开页仅提供出版社链接；需实名登录后下载站内全文 PDF。」）。
- **下载与绕过接口一律拒绝**：
  - `/api/pdf`、`/api/fulltext`（含 `GET` 与 `POST`）以及带下载参数的 `/api/acquire?download=1` 不再展示口令表单，也不再接受共享口令，未完成 Access 与审计配置前一律拒绝（`403 login_required` 或 `503 audit_unavailable`），绝不发放任何 PDF 字节。
  - 所有带 `link` 或 `t` 查询参数的请求一律立即返回 `404 pdf_link_disabled`。
- **只读与公共功能不受影响**：文献浏览、出版社/DOI 外链跳转，以及已缓存的只读 `GET /api/ql`、`GET /api/ai` 查询继续正常服务。

## 2. 人工生产步骤

### 第一步：创建 D1 审计表并绑定 `PDF_AUDIT_DB`

1. 确认使用的 D1 数据库：可复用与 `AI_BUDGET_DB`、`LIBRARY_DB` 相同的物理 D1 数据库（新建独立表 `pdf_download_audit`，与 `ai_budget_ledger`、`kv_mirror` 互不干扰），也可单独新建 D1 数据库。
2. 在本地使用已授权的 Wrangler 手工执行幂等 DDL（本仓库与 CI 不自动执行）：
   ```sh
   wrangler d1 execute <database-name> --remote --file d1/pdf_download_audit.sql
   ```
3. 验证表与索引已创建：
   ```sh
   wrangler d1 execute <database-name> --remote --command "SELECT name FROM sqlite_master WHERE type='table' AND name='pdf_download_audit';"
   ```
4. 在 Cloudflare Dashboard → Workers & Pages → `dryz-xinzhi` → Settings → Bindings → Production：
   - 添加 **D1 database** 绑定，Variable name 填写 **`PDF_AUDIT_DB`**，选择上述数据库。

### 第二步：设置 Secret `AUDIT_HASH_SALT`

1. 在本地终端生成强随机盐值（例如使用密码学随机生成器 `openssl rand -hex 32`；**切勿将生成结果粘贴到仓库、工单或聊天记录中**）。
2. 在 `dryz-xinzhi` → Settings → Variables and Secrets → Production 新增变量：
   - Name：**`AUDIT_HASH_SALT`**
   - Type：选择 **Encrypt / Secret**
   - Value：填入刚生成的随机盐值并保存。
3. 约定说明：`AUDIT_HASH_SALT` 用于在服务端对已验签邮箱计算 `SHA-256(salt + '\0' + email.trim().toLowerCase())` 前 24 位十六进制短哈希，以及对非空 `User-Agent` 计算 `SHA-256(salt + '\0ua\0' + ua)` 前 12 位短哈希；数据库不存明文邮箱、不存 IP、不存 User-Agent 明文。`PDF_AUDIT_DB` 与 `AUDIT_HASH_SALT` 缺一即触发 `503 audit_unavailable`（fail-closed）。

### 第三步：配置 Cloudflare Access 保护与「本科室核心成员」名单

1. 进入 Cloudflare Zero Trust → Access → Applications → Add an application → **Self-hosted**。
2. 保护路径配置（**必须逐条精确配置，严禁使用 `/api/fulltext*` 或 `/api/muse*` 通配**）：
   - **禁止通配**：`/api/fulltext*` 会误伤后台机器/只读接口 `/api/fulltext-worker`、`/api/fulltext-import`、`/api/fulltext-pending`；`/api/muse*` 会误伤 `/api/muse/claim`、`/api/muse/receipt`、`/api/muse/upload`、`/api/muse/review`、`/api/muse/protocol`。必须逐条使用精确路径（基于 `edge/src/08-router.js` 实际路由）。
   - 为正式域名 `learn.dryz.info` 配置覆盖以下面向人的精确路径（不含尾随 `*`）：
     - `/api/pdf`
     - `/api/fulltext`
     - `/api/fulltext-source`
     - `/api/acquire`
     - `/api/acquire/retry`
     - `/api/muse/request`
     - `/api/muse/retry`
     - `/api/muse/reader-upload`
     - **关于 `/api/acquire` 与 `/api/muse/request` 的可行路径配置与代价（严禁将它们留在 Access 外承担成员 `POST`）**：
       - **推荐方案（整条路径纳入 Access，即按上述 8 条精确路径配置）**：前端会直接向 `/api/acquire` 发送同源 `POST`（见 `src/app/00-core-data.js`），而 Worker 仅信任 Cloudflare Access 在边缘校验后注入的 `cf-access-jwt-assertion` 断言头，不直接信任浏览器 Cookie（如 `CF_Authorization`）。Cloudflare Access 自托管应用按 URL 路径匹配，无法按 HTTP Method 仅放行 `GET` 而拦截 `POST`；若把 `/api/acquire` 或 `/api/muse/request` 留在 Access 外，即使已在浏览器登录 Access 的成员发起 `POST`，也会因边缘未注入 `cf-access-jwt-assertion` 而被 Worker 返回 `403 login_required`。将 `/api/acquire` 与 `/api/muse/request` 整条纳入 Access 的代价是：匿名访客无法直接打开 Worker 的 `GET /api/acquire` 与 `GET /api/muse/request` 状态页，只能通过公开静态站页面与出版社/DOI 官网外链访问原文；好处是成员的所有 `GET`/`POST`（提交、直接下载 `?download=1` 与查看进度）都能稳定携带 Access JWT 正常工作，且无需维护额外路由。
       - **备选方案（仅在必须公开 `GET` 状态页时采用：拆出独立只读公开路由）**：若确需让匿名访客访问公开 `GET` 状态页，**不得**把 `/api/acquire` 或 `/api/muse/request` 留在 Access 之外承担成员 `POST`，而必须拆成两条独立路径——一条仅支持只读 `GET` 的公开状态查询路径（留在 Access 外，且 HTML 不含任何站内下载直链或 `download=1` 表单），另一条受 Access 保护的成员 `POST` 提交路径（列入 Access 精确路径列表，由边缘注入 `cf-access-jwt-assertion`）。代价是需在前端与 Worker 中额外维护两套路由并分别回归核对 Access 规则；在未拆出独立只读路径前，必须采用上面的推荐方案。
   - **机器接口与只读接口回归核对项**（每次调整 Access 规则后必须逐项核对未被 Access 边缘误拦，各自继续使用独立机器令牌 / OIDC 鉴权或公开只读约定）：
     - `/api/fulltext-worker`（GitHub Actions OIDC）
     - `/api/fulltext-import`（GitHub Actions OIDC）
     - `/api/fulltext-pending`（只读聚合信号，无敏感信息）
     - `/api/muse/claim`、`/api/muse/receipt`、`/api/muse/upload`（`MUSE_FULLTEXT_KEY` Bearer 鉴权）
     - `/api/muse/review`（GitHub Actions OIDC）
     - `/api/muse/protocol`（公开协议说明）
     - `/api/drive-archive`（GitHub Actions OIDC）
     - `/api/grok-fulltext-receipt`（Grok 回调鉴权）
     - `/api/machine/*`（`MACHINE_TOKENS` 机器角色令牌鉴权，含 `protocol`、`metadata-backfill`、`upload`、
       `status`、`tasks`、`scope-uncertain`、`abandoned`、
       `claim`、`renew`、`return`、`requeue`、`register`、`hold-review`、`d1-backfill`）
   - **重要：`*.pages.dev` 默认域名必须同样受 Cloudflare Access 保护，或直接在 Pages/Access 策略中关闭/拦截 `*.pages.dev` 访问**，防止外部通过默认 Pages 域名绕过主站 Access 门禁。
   - **重要：确认未误拦公开页面与只读缓存接口**——必须确保首页 `/`、`index.html`、`/assets/*`、`/shards/*`、`/feed.xml`、`/api/library`，以及只读缓存查询 `GET /api/ql`、`GET /api/ai` 继续允许匿名访客直接访问，不要用整站 `/*` Access 规则把公开文献站拦死。
   - **边缘拦截与 Worker 审计日志分工说明**：被 Cloudflare Access 在边缘直接拦下的请求**不会到达 Worker**，其拦截证据来自 **Cloudflare Zero Trust → Logs → Access**（Access 认证日志），Worker 的 D1 表 `pdf_download_audit` 看不到这些边缘拦截请求；所有实际到达 Worker 的下载请求与拒绝请求（包括绕过边缘或直接打到 Worker 的 `403 login_required`/`access_denied`、`404 pdf_link_disabled`、无效 ID/DOI 等早期拒绝、`405`/`403 pdf_origin` 等）均会在 Worker 侧向 `pdf_download_audit` 写入对应审计记录（其中拒绝审计写失败不会改变原本的拒绝响应状态码，而放行返回 PDF 字节前写入成功审计必须确认 D1 返回 `success === true` 且 `meta.changes === 1`，否则 fail-closed 返回 `503 audit_unavailable`）。
3. 创建 Access Policy（与 `ACCESS_ALLOWED_EMAILS` 保持最小权限一致）：
   - Action：`Allow`
   - Include：仅列入「本科室核心成员」授权邮箱（例如按具体邮箱列表规则配置；成员变动时同步增删 Access Policy 与 `ACCESS_ALLOWED_EMAILS`）。
4. 在 `dryz-xinzhi` → Settings → Variables and Secrets → Production 核对或配置以下环境变量（若已按 [上线清单-AI权限与预算](上线清单-AI权限与预算.md) 共用同一 Access 应用，核对一致即可，真实值不进仓库）：
   - `ACCESS_TEAM_DOMAIN`：Zero Trust 团队域名（如 `<team>.cloudflareaccess.com` 或 `https://<team>.cloudflareaccess.com`）
   - `ACCESS_AUD`：该 Access 应用的 **Application Audience (AUD) Tag**
   - `ACCESS_ALLOWED_EMAILS`：「本科室核心成员」邮箱白名单占位（逗号、分号或空白分隔，大小写不敏感；留空则全员拒绝）
   - 同时确认 `PDF_DOWNLOAD_ENABLED=true` 与 `GITHUB_LIBRARY_TOKEN`（Secret）仍在 Production 环境中有效。

### 第四步：在上线 B 的同一步关闭并清理旧口令与短链配置

在完成上述三步并准备发布政策 B 的**同一步**，在 `dryz-xinzhi` → Settings → Variables and Secrets → Production 中执行以下清理：

1. **关闭并删除 `PDF_SIGNED_LINK`**：删除变量 `PDF_SIGNED_LINK`（代码已永久下线签名短链逻辑，删除变量确保控制台无残留开关）。
2. **删除 Secret `PDF_DOWNLOAD_PASSPHRASE`**：删除共享全文口令 Secret，彻底退出共享口令机制（代码中已移除全部口令验证与口令回滚分支，移除该 Secret 后名单成员的所有获取、重试、上传、来源诊断与下载流程均完全可用）。
3. **移除历史变量 `PDF_PASSPHRASE_ROLLBACK`（若曾配置）**：确认未保留任何旧口令过渡开关。
4. 通过 `daily.yml` 触发一次 Production 重新部署，使绑定与变量变更生效。

## 3. 灰度验证步骤（Canary）

部署完成后按以下顺序逐项验收（每项失败均视为未通过）：

1. **匿名拒放验证（未带 Access JWT）**：
   - 未登录状态下请求 `GET /api/pdf?id=<公开文献ID>`、`GET /api/fulltext?doi=<有效DOI>`、`POST /api/acquire?doi=<有效DOI>&download=1`，以及四个面向人的维护/交互入口的 `GET` 与 `POST`（`/api/fulltext-source?doi=<有效DOI>`、`/api/muse/reader-upload?doi=<有效DOI>`、`/api/muse/retry?doi=<有效DOI>`、`/api/acquire/retry?doi=<有效DOI>`；伪造 `cf-access-authenticated-user-email`、Cookie `xz_maintainer=1` 或 `?maintainer=1` 均无效）。
   - 预期：一律返回 `403`（被 Cloudflare Access 边缘拦截返回 Access 登录页/拦截响应，直接到达 Worker 则返回 `403 login_required`），不展示口令表单、不渲染上传/重试/来源诊断表单、不输出任何 PDF 字节。
   - 日志与审计核查（按拦截位置区分）：
     - **被 Cloudflare Access 边缘拦截的请求**（未到达 Worker）：核查 **Cloudflare Zero Trust → Logs → Access** 中的拦截日志；D1 `pdf_download_audit` 不会出现该请求的记录。
     - **直接到达 Worker 的请求**：当 D1 与盐值配置正常时，核查 D1 `pdf_download_audit` 中出现 `email_hash = 'anon'`、`result_code = 'login_required'` 的审计行；若因**缺盐（`AUDIT_HASH_SALT` 缺失/空白）或 D1（`PDF_AUDIT_DB`）不可用**导致无法写入，拒绝响应仍保留 `403` 不变，核查 **Worker 日志**（同时实名下载校验会按第 4 步 fail-closed 返回 `503 audit_unavailable`）。
2. **未在名单成员拒放验证**：
   - 使用已通过 Access 登录、但邮箱**不在** `ACCESS_ALLOWED_EMAILS`（以及 Access Policy 名单）中的测试账号访问 `/api/pdf?id=<公开文献ID>`、`/api/fulltext?doi=<有效DOI>`，以及上述四个面向人的入口（`/api/fulltext-source`、`/api/muse/reader-upload`、`/api/muse/retry`、`/api/acquire/retry`）的 `GET` 与 `POST`。
   - 预期：返回 `403`（Access 边缘拦截或 Worker 返回 `403 access_denied`），不渲染交互表单、不发放 PDF。
   - 日志与审计核查（按拦截位置区分）：
     - **被 Access Policy 在边缘拦截的请求**：核查 **Cloudflare Zero Trust → Logs → Access**，D1 `pdf_download_audit` 无记录。
     - **到达 Worker 的请求**：D1 与盐值正常时，核查 D1 `pdf_download_audit` 中出现一条 `email_hash` 为 24 位十六进制非 `'anon'` 字符串、`result_code = 'access_denied'` 的审计行（无明文邮箱）；若缺盐或 D1 不可用，拒绝响应仍保留 `403`，核查 **Worker 日志**。
3. **退役短链 404（`pdf_link_disabled`）拒放验证**：
   - 分别请求 `/api/pdf?id=<公开文献ID>&link=1`、`/api/pdf?id=<公开文献ID>&t=<任意值>`、`/api/fulltext?doi=<有效DOI>&link=1` 与 `/api/acquire?doi=<有效DOI>&t=1`。
   - 预期：到达 Worker 一律返回 `404`（`pdf_link_disabled`），不发放 PDF；D1 与盐值正常时向 `pdf_download_audit` 写入 `result_code = 'pdf_link_disabled'` 审计行（若被 Access 边缘提前拦截则看 Access 日志；若缺盐或 D1 不可用，仍保持返回 `404` 并看 Worker 日志）。
4. **无效参数 400（`library_bad_doi` / `pdf_bad_id`）验收项**：
   - 分别请求 `/api/pdf?id=bad!id`（或缺失 `id`）、`/api/fulltext?doi=invalid`、`/api/acquire?doi=bad-doi`、`/api/acquire/retry?doi=bad-doi`、`/api/muse/request?doi=bad-doi`、`/api/muse/retry?doi=bad-doi`、`/api/muse/reader-upload?doi=bad-doi`、`/api/fulltext-source?doi=bad-doi`，以及向非 `/api/acquire` 入口附加 `download=1`（如 `/api/acquire/retry?doi=<有效DOI>&download=1`）。
   - 预期：到达 Worker 一律返回 `400`（`/api/pdf` 返回 `pdf_bad_id`，DOI 类入口返回 `library_bad_doi`；上传表单畸形返回 `400 pdf_bad_form`），不读取文献库数据、不发放 PDF；到达 Worker 且 D1/盐值正常时写入 `paper_key = 'unknown'`、`result_code = 'library_bad_doi'` / `'pdf_bad_id'` 审计行（缺盐或 D1 不可用时仍返回 `400` 并看 Worker 日志）。
5. **公开的状态 GET 验收项**（按推荐方案整条纳入 Access 时在 Access 边缘拦截；若按备选方案拆出独立只读公开路由，或在测试环境直连 Worker 检验匿名 `GET`）：
   - 匿名请求 `GET /api/acquire?doi=<有效DOI>`（不带 `download=1`）与 `GET /api/muse/request?doi=<有效DOI>`（覆盖已缓存 `available` 与未缓存/排队中状态）。
   - 预期：返回状态页 HTML（或 JSON），展示出版社 / DOI 外链（`https://doi.org/...`）及提示（`公开页仅提供出版社链接`），**绝不包含** `/api/fulltext` 或 `/api/pdf` 下载直链，也**绝不包含**指向 `download=1` 的站内下载表单（如「获取、保存并下载 PDF」）；若这两个路径已整条纳入 Access 保护，则匿名 GET 应在 Access 边缘返回拦截响应（看 Access 日志）。
6. **实名下载成功与审计行核查**：
   - 使用在 `ACCESS_ALLOWED_EMAILS` 白名单内的「本科室核心成员」账号通过 Access 登录。
   - 在浏览器打开 `?maintainer=1` 维护者模式，验证卡片/阅读面板显示「内部下载」链接并点击下载（或直接访问 `GET /api/pdf?id=<公开文献ID>`、`GET /api/fulltext?doi=<有效DOI>`），并核验 `/api/fulltext-source`、`/api/muse/reader-upload`、`/api/muse/retry`、`/api/acquire/retry` 在实名成员访问时 `GET` 表单与 `POST` 操作均正常可用。
   - 预期：下载返回 `200`、`Content-Type: application/pdf`、`Cache-Control: private, no-store`，浏览器保存的 PDF 完整可打开。
   - 核查 D1 `pdf_download_audit`：对应时间写入 `result_code = 'success'`、`entry_type` 为 `GET:/api/pdf` 或 `GET:/api/fulltext`、`paper_key` 为 `id:<公开文献ID>` 或 `doi:<规范化DOI>`、`email_hash` 为 24 位十六进制哈希（若因缺盐或 D1 不可用导致无法写库，应 fail-closed 返回 `503 audit_unavailable` 且零 PDF 字节，同步在 Worker 日志核查）。
7. **公开页与只读 AI 缓存回查**：
   - 匿名访问正式域名首页与文献库详情：确认页面无「下载 PDF」/「可下载」按钮、无「输入全文口令」提示，出版社 `官网原文 ↗` 链接正常打开；已有 `GET /api/ai` 与 `GET /api/ql` 缓存正常返回 `200`。

## 4. 应急与回滚办法

- **紧急停用站内下载（无需重新部署）**：
  - 在 Production 环境变量中清空 `ACCESS_ALLOWED_EMAILS`，或将 `PDF_DOWNLOAD_ENABLED` 设为非 `true`（如 `false`），立即停止所有站内 PDF 下载；公开页与出版社外链完全不受影响。
- **不提供共享口令回滚**：
  - 代码已彻底拆除共享口令验证与 `PDF_PASSPHRASE_ROLLBACK` 分支，任何情况下均不再接受共享口令或匿名发放 PDF 字节。
- **代码版本回滚**：
  - 可通过 Cloudflare Pages 部署历史回滚到上一个已验证版本，或回退 Git 提交后经 `daily.yml` 发布；回滚代码不会删除 D1 中的 `pdf_download_audit` 表与已有审计日志。

## 5. 审计抽查 SQL 示例与保留期建议

### 5.1 保留期建议

- 建议保留期为 **180 天至 365 天**。
- 本仓库与 CI **暂不实现**自动删除或定时清理任务；需要清理超期记录时，由维护者根据实际保留天数手工执行按 `ts_utc_ms` 截止时间戳的条件 `DELETE`。

### 5.2 审计抽查只读 SQL 示例

以下查询均可直接通过 Wrangler 在远程 D1 库只读执行（将 `<database-name>` 替换为实际 D1 库名）：

1. **按 UTC 日统计各结果码（成功 / 拒绝 / 异常）次数**：
   ```sh
   wrangler d1 execute <database-name> --remote --command "
   SELECT date(ts_utc_ms / 1000, 'unixepoch') AS utc_day,
          result_code,
          COUNT(*) AS n
   FROM pdf_download_audit
   GROUP BY utc_day, result_code
   ORDER BY utc_day DESC, n DESC
   LIMIT 60;"
   ```
2. **按 `email_hash` 统计各成员（含 `'anon'`）成功与失败次数**：
   ```sh
   wrangler d1 execute <database-name> --remote --command "
   SELECT email_hash,
          SUM(CASE WHEN result_code = 'success' THEN 1 ELSE 0 END) AS ok_count,
          SUM(CASE WHEN result_code != 'success' THEN 1 ELSE 0 END) AS fail_count,
          MAX(datetime(ts_utc_ms / 1000, 'unixepoch')) AS last_seen_utc
   FROM pdf_download_audit
   GROUP BY email_hash
   ORDER BY ok_count DESC, fail_count DESC
   LIMIT 50;"
   ```
3. **按 `paper_key` 排查高频下载或文件异常文献**：
   ```sh
   wrangler d1 execute <database-name> --remote --command "
   SELECT paper_key,
          result_code,
          COUNT(*) AS n
   FROM pdf_download_audit
   GROUP BY paper_key, result_code
   ORDER BY n DESC
   LIMIT 50;"
   ```
4. **查看最近 20 条审计明细（不含任何明文邮箱或 IP）**：
   ```sh
   wrangler d1 execute <database-name> --remote --command "
   SELECT id,
          datetime(ts_utc_ms / 1000, 'unixepoch') AS ts_utc,
          email_hash,
          paper_key,
          result_code,
          entry_type,
          ua_hash
   FROM pdf_download_audit
   ORDER BY ts_utc_ms DESC
   LIMIT 20;"
   ```

## 6. `config/pdf_index_keys.json` 作用域说明

- **本任务不刷新 `config/pdf_index_keys.json` 快照**，继续沿用仓库当前提交的 schema 3 快照。
- 公开构建仍使用该快照为 `_worker.js` 注入 `PDF_LIBRARY` 与 `SCOPE_UNCERTAIN_LIST` 供内部下载匹配与范围校验，同时在公开静态包中强制清空 `LIBRARY.pdfIds = []`。
- 服务端在 Access 实名鉴权与审计校验通过后，仍从私有 `dodoxiaxia/AI-` 的当前索引执行实时匹配与文件完整性核验；若后续向 `AI-` 增补新 PDF 并需更新构建期索引键快照，另按既有维护流程运行 `python3 scripts/refresh_pdf_index_keys.py` 提交更新。
