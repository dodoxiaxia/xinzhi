# 按 DOI 获取全文并加入文献库

> 一次口令下载候选：同一个获取表单保存后直接返回 PDF，不持久保存口令；未接通的订阅/三端桥仍准确标示。见 [本轮修复、生产 API 证据与桥接缺口](archive/doi-direct-download-handoff-20261008.md)。候选上线以主集成验收发布为准。

> 2026-10-09 新增默认关闭的 [汉堡与 Grok 全文接入候选](汉堡与Grok全文接入.md)：复用原 Bot Routine 进行按需归档并通过固定提交回传核验。本文默认即时模式与保留的旧 GHA 队列说明继续适用；本轮未启用生产接入。

v14.1 延续科室内部试用的共享全文口令，暂不增加注册登录。顶栏输入准确 DOI 或 doi.org 链接后，系统跨精选、文献雷达（含归档）和文献库精确查重，不受当前时间、专科和期刊筛选影响。普通关键词仍沿用原检索逻辑。

未收录的 DOI 可点击“获取全文并加入文献库”；雷达已收录但尚无 PDF 的文献也有获取入口。默认沿用即时模式：口令验证通过后在本次请求中查证官方题录，先尝试 GitHub 已有文件，再尝试同 DOI 的开放全文来源。题录查证失败不新增虚构文献。题录已查证而未取得文件时，文献库标为待补全文或需要核实。v14.2.1 尚为待协调候选，后台队列默认不激活。

## 获取、保存与下载

- `/api/library` 只读补充题录，分页返回安全公共字段。按 DOI 查询只读取已经保存的结果，不触发外部查询或模型。
- `/api/acquire?doi=…` 的 GET 默认展示口令表单；POST 验证同源请求和口令后即时查询与保存，成功缓存直接复用。只有经独立验收且明确启用的队列模式才保存后台任务、复用活动任务和返回任务状态。`/api/acquire/retry?doi=…` 保留重新打开口令表单的兼容入口。口令不进 URL、回显、浏览器存储或公共题录。
- `/api/fulltext?doi=…` 为补录全文下载入口，继续逐次输入口令。原有 `/api/pdf?id=…` 保留原下载流程。
- `QL_KV` 中的补录命名空间与 AI 缓存独立。PDF 使用二进制及内容地址保存，先保存文件，再保存引用该文件的题录；公开响应不含存储键、GitHub 私有路径、原始索引、哈希或凭据。

补录层独立于静态 `data/library.json` 和 `state`，页面加载或返回页面时合并。因此日常发布不会覆盖新增题录。相同 DOI 优先复用已有静态文章及其 ID；官方题录、HOLD、导读和医生审核字段不会被补录层改写。题名与补录题录冲突时不得将新 PDF 静默绑定到旧题名。

这里的保存目标是 Cloudflare `QL_KV`。当前 DOI 流程不向私有 GitHub 文献仓库、Google Drive、Macmini 文献夹或 815 台账写入；下载附件也不构成这些目标的同步回执。三端归档需要独立的归档任务逐项回读核验。

KV 是最终一致存储：刚保存的记录可能稍后才出现在另一浏览器中，返回文献库后可刷新收录状态。并发限制为尽力防重复，不作为严格互斥保证；同一 DOI 的成功缓存优先复用。

v14.1.2—v14.2.12 的即时模式曾给所有未取得 PDF 的结果统一五分钟冷却。2026-10-08 候选修复将已保存题录但无可用 PDF 来源的情况标为 `manual_needed`：没有倒计时，需人工处理，归档后只检查已有 GitHub 文件。来源对应需核验同样不展示等待期限。只有真正的临时故障/额度限制保留冷却；上游 429 保存暂停，展示实际提供的 Retry-After，到期不会自动恢复。存储同步仍提示约一分钟后主动重新下载。JSON 的 `retryAfter` 是毫秒时间戳，`retryAfterSeconds` 和响应头是剩余秒数；这些不承诺取得 PDF。原队列是否启用仍以实际配置为准。具体断点、已知索引范围和本文尚未闭合的复用验收见 [JACC 修复交接](archive/doi-jacc-manual-needed-20261008.md)。

## 来源与核验范围

官方 DOI 题录、GitHub 固定版本索引及文件、开放获取 API 的 DOI 与 PDF 来源链分别核验。GitHub 文件校验大小、PDF 文件头、索引 SHA-256 和 Git blob；开放 PDF 限制可信 HTTPS 来源、逐跳重定向、时限和大小，并检验真实 PDF 内容类型/文件头及完整性。不能确认来源对应关系、存在题录冲突、返回登录页或 HTML 时，不显示全文可用。

本版的“已获取”表示来源对应和文件取得，不表示医生已阅读、医学内容终审或生成了全文精读。新获取路径与机器/读者上传的单篇上限为 50 MiB（`LIBRARY_MAX_PDF_BYTES`）；按文献 ID 的既有 GitHub 下载仍为 20 MiB。超过上限保留官方原文入口。DOI 有效也不保证存在可取得的 PDF。

已审题录裁决从 `config/public_library_adjudications.json` 严格投影到 Worker，保留固定源版本及已接受题名。DOI Worker 不负责静态快照导入；自 v14.1.1 起，CI 在恢复 state 后独立应用获批的 1268 条公开题录快照，再进行构建。该配置与加载器纳入构建输入哈希，修改政策后旧发布包不能继续通过完整性检查。

## 运行配置与发布

复用现有 Production 的 `QL_KV`、`PDF_DOWNLOAD_ENABLED=true` 和 `GITHUB_LIBRARY_TOKEN`（AI- Contents 只读）。默认口令验证与可选 Secret `PDF_DOWNLOAD_PASSPHRASE` 沿用既有设置。新增题录和文件写入 KV，不要求给 GitHub 凭据新增写权限，不调用模型。

网站部署仍沿用唯一 `daily-refresh` 发布入口，构建和发布仍为六文件。独立 `fulltext-queue` 只领取和执行下载任务，不构建或部署网站。新增 Worker/UI 测试和题录政策投影测试纳入发布前门禁。实际上线以 Actions 部署成功、生产获取与下载核验为准，离线模拟通过不代表已上线。

Actions 中使用 `node scripts/test_doi_library_ui.cjs --helpers-only` 运行无第三方依赖的实际 UI helper 合同；完整浏览器验证使用不带参数的同一测试（需本地 Playwright 与 Chromium），在发布前另行运行，CI 不依赖隐式安装的浏览器。

2026-10-07 发布前验证：313 项脚本测试及 38 项本地服务测试通过，原阅读、PDF、公开摘要、研究比较、信源、周榜和首帧/URL 检查通过。新增 DOI Worker/UI 边界和独立审阅通过。Chromium 从真实页面获取原先未收录的 PLOS 论文 `10.1371/journal.pone.0174944`，公开 Crossref/Unpaywall/PDF 请求成功，下载为 1,428,808 字节，SHA-256 为 `690575cc821768ed4999307fc0e58965c4b1e49fec1aab117a8e5e2409e0015b`；已验证错误口令零来源请求/零写入、重复获取不重复收录、DOI 与题名回搜和手机布局。该本地浏览器验证使用内存存储和空 GitHub 索引模拟，未据此宣称生产补录已完成。

## v14.2 后台下载与回传（保留的未启用方案）

以下是独立任务 `01a1152b-e819-73bf-9934-bf37086780f5` 的队列设计，不是已上线运行状态。PR6 / main `12701e17` 在更新 `xinzhi-cron` 时遭遇“ No access to the specified service ”，Pages/state 均 skipped。v14.2.1 候选移除 daily-refresh 中的调度器部署步骤，保留既有 Pages 发布权限和日更调度；不修改或部署现网 Cloudflare 调度器。原 daily 兜底仍不得被本候选悄然替换。

提交后立即保存 `library:job:` 任务及 `library:queue:` 指针，不等待外部文献源。下面这句是当时未启用的队列方案，不是当前源码：方案曾打算让 Cloudflare `xinzhi-cron` 读取 `/api/fulltext-pending`，再触发 `fulltext.yml`。仓库里的 `workers/cron-dispatch` 已与线上脚本对齐：`7 */2 * * *` 派发 `daily.yml`（正文 `{ref:'main', inputs:{mode:'fast'}}`），不再先查 `/api/fulltext-pending`，也不再派发 `fulltext.yml`；Actions 不部署这个 Worker，合并不会改线上定时器。全文工作流仍可在 GitHub Actions 手动运行。实际启动可能延迟。每批最多 5 篇，工作流串行执行，不与网站日更共享并发组。

任务状态为排队、获取中、已取得全文、无可用全文、需核验或失败。获取页每 15 秒通过 GET 更新；原网站精确 DOI 搜索也只读轮询，在页面隐藏时暂停，返回后恢复，连续轮询最多 1 小时。关闭页面不取消任务。取得文件后沿用题录合并、文件校验和口令下载接口；补录不改既有题录 ID、已审日期、HOLD、导读或医生审核字段。

来源临时故障最多尝试 3 次，自动重试间隔分别至少 1 分钟、10 分钟，实际执行仍等待后台调度；没有可用全文或来源关联失败就结束，不无限重试。任务超过 24 小时仍未执行会显示失败并允许重新提交，已完成任务保留 7 天。首次提交计入现有日额度，自动重试不重复计额。

GitHub job 使用 `id-token: write` 临时身份调用 `/api/fulltext-worker`，固定验证 GitHub issuer/JWKS、RS256 签名、audience、本仓库名称和 numeric ID、main 分支、指定 `fulltext.yml`、GitHub 托管 runner、有效期和事件类型。它不使用或接收用户口令、GitHub PDF 凭据、PDF 正文或模型 Secret。文件检索仍在网站受保护后台执行，PDF 存入原 QL_KV，由网站供下载；不新建 GitHub 私有库写入或 Mac/Drive 归档流程。

原方案拟复用 `xinzhi-cron` 既有 `GH_TOKEN`（仅本仓库 Actions 读写），但更换现网调度器职责及相关部署尚未完成协调。本 UI 候选不执行该切换、不申请新 token 或扩大权限；原 GitHub 两小时和每日调度保留。队列调度器源码仍保留供独立任务验收，不再作为 Pages 发布门禁。

后台短时 OIDC 身份只能领取和运行任务，不能提交任意文件、外部 URL 或题录。读者口令不能访问工作接口。队列指针与记录允许 KV 同步延迟，领取的 lease 有界，失联任务可恢复；跨地区软去重与限制不作为严格原子保证。

本候选只有 Worker 非秘密配置 `FULLTEXT_ASYNC_ENABLED` 明确等于字符串 `true` 时才启用任务读取、入队、领取与执行；未设置或为其它值时采用即时模式，队列信号返回无任务，工作接口返回 `job_disabled`，不读取/删除/处理已有排队记录。GitHub `fulltext-queue` job 另需仓库非秘密变量 `FULLTEXT_ASYNC_ENABLED=true` 才运行；两个配置属于不同平台，不能混同。本轮未设置任何变量。以后启用前必须先完成调度器身份/职责、权限、Pages/工作流配套与真实任务验收，并由统筹确认；已有暂停任务需明确处理，不能把默认关闭误说成后台继续运行。

GitHub runner 实际通过 OIDC 领取/运行边缘服务任务，PDF 进入 QL_KV。初次 push 的 `processed:0 / waiting_for_website_deploy` 绿灯或队列关闭后的 skipped 都不是成功下载，也不替代815/三端归档执行者。后台下载只能取得可访问的来源，机构登录会话未迁移到云端，排队不保证能取得所有有效 DOI 的全文。

验证入口：`node scripts/test_fulltext_jobs.cjs`、`node scripts/test_fulltext_dispatcher.cjs`、`node scripts/test_doi_library_worker.cjs`、`node scripts/test_doi_library_ui.cjs`。Worker、调度器及 UI helper 在网站发布前运行，完整浏览器流程在本地执行。
