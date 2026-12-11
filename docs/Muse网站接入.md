# Muse 接入知新文献库

网站：https://learn.dryz.info/ 。本协议让现有 Muse 领取读者提交的 DOI，下载原件、上传私有 Drive「Muse 文献收件箱」，并回传原件。网站另行核验 PDF 后提供受全文口令保护的下载。Muse 不需要对外 Webhook。

可直接转发给 Muse 的在线协议：https://learn.dryz.info/api/muse/protocol 。网页同时显示实际是否已启用；机器 GET 返回 JSON 协议，不读取任务或原件。

## 下载角色已退出（过渡期）

Muse 不再承担下载。新的下载队列见 [机器下载接口](机器下载接口.md)（`/api/machine/protocol`）。

下面这些旧接口在过渡期保持原样可用，不删除、到点也不自动关闭：

- `POST /api/muse/claim`、`POST /api/muse/receipt`、`PUT /api/muse/upload`
- 读者把已停止的任务放回下载队列：`/api/muse/retry`（页面按钮仍是「确认重新入队」；文案不再写由 Muse 领取）

计划收口日期默认 **2026-12-12**。Pages 环境变量 `MUSE_DOWNLOAD_RETIRE_ON`（`YYYY-MM-DD`）只改变协议页和机器协议里显示的日期。真正关闭靠环境变量 `MUSE_LEGACY_ENDPOINTS_DISABLED`（普通变量，不是 Secret；默认关，只认字符串 `true`）：打开后 `POST /api/muse/claim`、`POST /api/muse/receipt`、`PUT /api/muse/upload` 在认证之前直接返回 410 `muse_retired`（不读 `MUSE_FULLTEXT_KEY`、不访问 KV、任何方法和凭据都一样），`/api/muse/protocol` 的 `deprecation.closed` 变为 true、`closedEndpoints` 列出这三个。`/api/muse/request`、`/api/muse/retry`、`/api/muse/reader-upload`、`/api/muse/review`（每小时核验用）、`/api/acquire` 和 `/api/machine/*` 完全不变。**不要**删除或轮换 `MUSE_FULLTEXT_KEY`、也不要把 `MUSE_FULLTEXT_ENABLED` 设为 false：站内「获取全文」和重试依赖它们。该变量只对新部署生效；回滚是删除或改成 false 后再发布一次。旧共享密钥在机器接口里的角色另由 `MACHINE_LEGACY_REVOKED` 控制，与此开关互不影响。旧领取接口仍然只扫描队列的前 10 条，新的机器领取接口不受这 10 条限制。

## 2026-10-10 实际对接与恢复

当前收件箱是私有 [Muse 文献收件箱](https://drive.google.com/drive/folders/128WvPnTcp3jOqlOjtsrgKjv3ihVGEOQO)。对话已核对文件夹和样本只有所有者访问，本次未重复检查 Drive ACL；原“文献”文件夹及正式三端归档保持不动。后续上传须核实没有 anyone/domain 权限。

领取后立即在 Muse 私有环境保存 DOI、taskId、leaseId、阶段、原件路径及哈希；这些任务凭据不提交 GitHub。浏览器下载耗时时仍每五分钟续租：下载阶段发送 running；已经发送 uploaded 回执进入上传阶段时，只能重发相同 sha256/bytes/driveFileId 的 uploaded 回执续租，不能退回 running。先 uploaded 回执，再 PUT 同一原件。

401/403/429、登录失效或来源拦截时停止，保存检查点并通知；租约过期不另行下载。失败任务由读者用既有全文口令在 `/api/muse/retry?doi=…` 确认恢复，再领取任务并复用已存原件。Muse 的机器密钥不能替代网站全文口令。“一分钟”是状态刷新间隔，不是下载完成承诺。

网站核验 `muse-review.yml` 已观察到 schedule 成功；最新已读日志 processed=0，不能据此确认某篇已通过。LA-HCM `10.1093/ehjci/jeag280` 10/10 晚公网读取为 `review / verification_rejected`（10/09 21:09，早于接受稿修复 f3e0ff8）；随后运行 recheck_doi 单篇复核（[38045612306](https://github.com/dodoxiaxia/xinzhi/actions/runs/38045612306)，未重新下载），公开状态变为 `available`。完整来源与证据见 [同步总账](云端协同同步总账-20261010.md)；读者任务页的状态展示与下载路径见 [运行依赖与故障复盘](运行依赖与故障复盘-20261010.md)。

## 2026-10-12 不依赖 Muse 的两条路

`10.1093/ehjci/jeag228` 于 10/10 入队后一直没人领取：Muse 下载端定时任务仍未创建，旧规则排队满 24 小时即作废，读者只看到“需维护者核查”。现在：

- **开放获取先试**：提交请求或恢复任务时，先用 Crossref 登记的 PDF 链接与 Unpaywall/OpenAlex 找开放获取副本；取得的原件进入同一私有隔离区，仍须 `muse-review.yml` 双解析器核验后才能下载。来源拦截（如出版社的 Cloudflare 验证）、超时或文件过小时照常排给 Muse。
- **读者自传 PDF**：`/api/muse/reader-upload?doi=…`（GET 为表单，POST 为 multipart：`pdf` 文件 + `passphrase` 全文口令）。读者在自己的浏览器里打开原文（开放获取或汉堡登录）下载后上传，原件进入同一隔离区与核验流程；不记录 Drive，`archive.sides.drive` 保持 `pending`。Muse 正在领取或已有原件待核验时拒绝（409 `muse_busy`）。排队中、已停止、待核验未通过或需重新登录的任务页都显示上传入口。
- **排队期延长到 6 天**：未被领取的请求在任务记录 7 天有效期内一直可被 Muse 领取，不再一天后作废。

### 收到原件后立即核验（可选令牌）

GitHub 的 `23 * * * *` 定时实际常隔三四小时才运行。网站在收到新原件（读者上传、开放获取、Muse PUT）时，会用 `MUSE_REVIEW_DISPATCH_TOKEN` 立即触发一次 `muse-review.yml`；60 秒内多次收到只触发一次。触发失败不影响上传，定时核验照常兜底。没有配置令牌时行为与原来相同。

**即时运行会多等一会儿（2026-11-12 起）**：Cloudflare KV 的列表和读取是最终一致的，新任务在另一个节点上最多约 60 秒才可见。运行刚被触发时去领任务，可能读不到刚写入的候选，结果是 `processed:0`，上传的原件就留到下一次定时（实测定时运行间隔 5–9 小时）。现在由 `workflow_dispatch` 触发的运行在领不到任务时每 15 秒再领一次，最多再等约两分钟（领到一篇后重新计时）；定时运行和单篇复核运行不等待。网站的触发去重键同时从 120 秒改为 60 秒（KV 允许的最短有效期），这样 60 秒内的上传都落在某次运行的等待窗口里。这一改动不需要新增 Secret，也不改工作流文件；公开仓库的 GitHub 托管 runner 分钟数免费，每次即时触发多占约 2–3 分钟。

配置步骤（维护者）：

1. GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token。
2. Repository access 选 **Only select repositories → dodoxiaxia/xinzhi**；Permissions 里只把 **Actions** 设为 **Read and write**（Metadata 只读会自动带上），其他都不选。有效期按需设置，到期前更换。
3. Cloudflare → Workers & Pages → `dryz-xinzhi` → Settings → Variables and Secrets → Production，新增 **Secret** `MUSE_REVIEW_DISPATCH_TOKEN`，值为上面的令牌；保存后重新部署 Production（或等下一次发布）。
4. 验证：上传一篇后，几分钟内 Actions 里应出现一次 `workflow_dispatch` 的 muse-original-verification。

令牌只能触发工作流，不能读写代码、PDF 或 Muse 凭据；核验本身仍用 GitHub OIDC。

## 2026-10-12 全部全文同步到 Drive

网站 `QL_KV` 里每一份已核验全文（Muse、读者自传、开放获取、旧有 DOI 补录）都由 GitHub 工作流 `drive-archive.yml` 复制到私有「Muse 文献收件箱」。网站仍不持有任何 Drive 凭据：

- 新原件写入 `QL_KV` 时登记 `library:drive-pending:<sha256>`；Muse 回传过 `driveFileId` 的原件核验通过时直接记为已归档，不重复上传。
- 工作流每小时第 41 分钟运行：凭短时 OIDC 调 `/api/drive-archive` 领取、取原件并核对 sha256，用 Drive 凭据上传，核对 Drive 返回的 md5/sha256 与大小，确认文件没有 anyone/domain 共享，最后回传文件 ID（记在 `library:drive:<sha256>`）。崩溃重跑按 `appProperties.xinzhiSha256` 复用已上传文件。
- 文件名为「题名 [DOI 中 / 换成 _].pdf」。

2026-12-04 增补的自动二进制归档方案（本变更起）：`drive-archive` 的手动运行可填 `doi` + `sha256`，用已核验全文直接优先归档该篇，不等待按 sha256 排序的队列；标题不可得时目标文件名为 `[DOI].pdf`，正常队列仍用题名。仓库 Variables 可新增 `GDRIVE_EXTRA_FOLDER_IDS`（逗号分隔的额外 Drive 文件夹 ID）；主文件夹仍是私有 Muse 收件箱并继续强制拒绝 anyone/domain 权限，额外文件夹按管理员显式配置的企业归档目的地复制同一份二进制并核对 md5/sha256/大小，共享 ACL 由该目的地自身管理。文件夹 ID 只放 Actions Variables，不进公开仓库。

一次性配置（未配置时工作流只给出警告，不报错）：

1. Google Cloud 项目启用 Drive API；OAuth 同意屏幕选「内部」（dryz.info Workspace，刷新令牌不会 7 天过期）；创建「桌面应用」OAuth 客户端。
2. 以收件箱所有者 dryz@dryz.info 登录，授权范围 `https://www.googleapis.com/auth/drive`（收件箱不是该应用创建的，`drive.file` 写不进去），取得刷新令牌。
3. GitHub 仓库 Settings → Secrets：`GDRIVE_CLIENT_ID`、`GDRIVE_CLIENT_SECRET`、`GDRIVE_REFRESH_TOKEN`；Variables：`GDRIVE_FOLDER_ID` = `128WvPnTcp3jOqlOjtsrgKjv3ihVGEOQO`。
4. 合并部署后，在 Actions 手动运行 `drive-archive` 并勾选 backfill，一次性把已有全文补齐。

## 先在私密配置中完成这一步

Cloudflare Pages 项目 `dryz-xinzhi` 的 Production 环境设置：

| 配置 | 内容 |
| --- | --- |
| `MUSE_FULLTEXT_ENABLED` | 字符串 `true` |
| `MUSE_FULLTEXT_KEY` | 独立随机密钥，32–128 位，仅英文字母、数字、下划线或短横线；建议 32 个随机字节编码为 base64url |
| `GROK_FULLTEXT_ENABLED` | 关闭或字符串 `false` |
| `FULLTEXT_ASYNC_ENABLED` | 关闭或字符串 `false` |

把同一个 `MUSE_FULLTEXT_KEY` 保存在 Muse 的私密配置。不要发给 Codex、粘贴到聊天、写入代码或 URL；不要使用汉堡密码、Cookie、GitHub token 或网站全文口令代替它。继续保留已有 `QL_KV` 与 `PDF_DOWNLOAD_ENABLED=true`。保存后重新部署 Production，并确认在线协议显示“已启用”。本协议不读取或修改汉堡会话，也不新增 GitHub/Drive 写凭据。

开关未设置时，Muse 领取与读者派发保持关闭。GitHub 的核验任务使用短时 OIDC，只能核验已上传原件，不持有 Muse 密钥。既有全文导入使用另一独立 OIDC 范围。

生产 GitHub 已启用 immutable subject。网站接受精确的既有默认主分支身份，以及 `repo:dodoxiaxia@214921265/xinzhi@1397425558:ref:refs/heads/main`；同时固定签名、issuer、audience、仓库及 ID、主分支、GitHub 托管 runner 和专用工作流。没有改变 GitHub 认证模板或放宽到其他账户、仓库、环境、分支。导入先检查 `protocolVersion:7`、Muse 核验先检查版本 3 部署就绪，再申请短时令牌。

Cloudflare 运行时取 GitHub 公钥失败时，优先使用随 Worker 发布的官方公钥缓存。既有发布任务从唯一官方 HTTPS 地址刷新公钥，验证 RSA/算法/用途/标识及强度，缓存有效期 24 小时；仅放当前发布器的 `.local`，不从 state 恢复信任材料。过期或未知公钥仍需成功取钥并验签，否则拒绝认证。复用原发布周期，增加正常客户端 User-Agent，未关闭 TLS、签名或网络防护；公钥不是凭据。

Cloudflare Workers 只接受 `redirect:"manual"` 或 `"follow"`。请求使用 `manual` 并检查每一跳：公钥、LFS batch、存储对象和既有 Bot 派发拒绝重定向。GitHub LFS 对象接口仅接受 AI- 仓库与已核对的同一 SHA256 对象路径；其响应可向 GitHub `github-cloud` 存储跳转一次，剥离 RemoteAuth 等所有认证头。RemoteAuth 仅允许发往上述精确 GitHub 对象接口，不接收其他授权头或 Cookie。支持同一 GitHub 存储桶的标准 AWS 区域/dualstack/加速/路径形式，以及实际认证 batch 响应中的精确域名 `github-cloud.githubusercontent.com`。GitHub Contents 固定路径按原白名单处理。workerd 回归在本地模拟来源检查签名、原件回读、限定跳转与认证头隔离、拒绝响应停止，不访问外网。

## 直接交给 Muse 的任务说明

以下是 Muse 要的五项信息和完整执行约定，可以转发本节。密钥在上一步私密配置中交接。

1. 网站是 `https://learn.dryz.info/`。所有 Muse 机器请求带 `Authorization: Bearer <私密配置中的 MUSE_FULLTEXT_KEY>`，禁止把密钥放入查询参数、日志或结果。读者照常在网站表单输入全文口令。
2. 待办通过 `POST https://learn.dryz.info/api/muse/claim` 领取；`Content-Type: application/json`，请求正文 `{}`。每次只领一篇，返回 `{"ok":true,"task":null}` 表示没有待办；有任务时返回下述 JSON。
3. 进度和完成信息 `POST https://learn.dryz.info/api/muse/receipt`，JSON 结构见下；PDF 原件另行 `PUT https://learn.dryz.info/api/muse/upload`。只返回私有 Drive 链接不能完成网站导入。
4. 协议支持每 10 分钟轮询一次，但截至 2026-10-10 的执行对话，Muse 下载端定时任务保持未创建。当前按获授权的一次性任务执行；未来启用须沿用唯一消费者，无任务静默，有失败或需重新登录才通知维护者。不能将此协议或 GitHub 核验 cron 当作 Muse cron 已开启。
5. 每轮最多三篇，串行处理。每篇结束后再领下一篇。按 DOI 复用现有 Muse 下载结果和原领取账本，已有文件不再次从出版社下载。

领取响应示例（`taskId`、`leaseId` 必须使用网站当次返回的值）：

```json
{
  "ok": true,
  "task": {
    "schemaVersion": 1,
    "taskId": "00000000-0000-4000-8000-000000000001",
    "doi": "10.1016/j.jacc.2024.02.026",
    "title": "The Natural History of Atrial Functional Mitral Regurgitation",
    "leaseId": "00000000-0000-4000-8000-000000000002",
    "leaseUntil": "2026-10-09T12:20:00.000Z",
    "idempotencyKey": "doi:10.1016/j.jacc.2024.02.026",
    "sources": ["open_access", "authorized_hamburg"],
    "institutionLoginUrl": "https://login.emedien3.sub.uni-hamburg.de/han/ScienceDirectElsevierJournalBackfiles",
    "institutionUrl": "https://dx-1doi-1org-10039f8q70087.emedien3.sub.uni-hamburg.de/10.1016/j.jacc.2024.02.026",
    "receiptUrl": "https://learn.dryz.info/api/muse/receipt",
    "uploadUrl": "https://learn.dryz.info/api/muse/upload"
  }
}
```

执行约定：

- 先检查现有原件和领取账本，再沿用现有 `lit-download` 的开放获取和已授权汉堡浏览器流程。仅使用领取响应的 `sources`；不使用 Sci-Hub 等其他来源。网站不接收汉堡账号、密码、Cookie、登录截图或临时下载 URL。
- 每五分钟回传一次 `state:"running"`，续当前任务的 20 分钟租约；一次获取最长两小时。不因网站响应丢失或租约过期另领同一 DOI、另开下载消费者。
- 遇到重新登录，回传 `state:"login_required"` 并通知维护者在原 Muse 授权浏览器处理。登录确认后可用原 `taskId`/`leaseId` 回传 `running` 恢复（任务创建后 24 小时内）。不定期刷新 Cookie，不猜测会话时长。
- 下载原件需核实 `%PDF-`、完整页面、首页题名，以及正文任一页的 DOI、非错误页。保留原字节，不重写、压缩、转换、加水印或“修复”PDF。上传 Drive 时保持私有。
- 上传 Drive 后，计算同一原件的 SHA256 与字节数，回传 `uploaded`；随后上传完全相同的原字节。失败回传 `failed`，先核查原因，不能盲目重试出版社或自动创建替代任务。
- 401/403/409/413/415 立即停止本任务并通知维护者；来源拒绝、验证或限流同样停止，不换客户端、代理或地址绕过。只有存储同步待确认的 503 可以在保留原文件和原任务的前提下稍后回传/上传，不能重新下载。

进度 JSON：

```json
{
  "taskId": "<网站返回 taskId>",
  "doi": "<网站返回规范 DOI>",
  "leaseId": "<网站返回 leaseId>",
  "state": "running"
}
```

`state` 还可为 `login_required` 或 `failed`；此时不附 PDF 字段。完成 Drive 上传后的 JSON：

```json
{
  "taskId": "<网站返回 taskId>",
  "doi": "<网站返回规范 DOI>",
  "leaseId": "<网站返回 leaseId>",
  "state": "uploaded",
  "sha256": "<PDF 原件的 64 位小写 SHA256>",
  "bytes": 598119,
  "driveFileId": "<Drive 文件 ID，不是链接>"
}
```

原件上传使用 `PUT /api/muse/upload`，正文直接为 PDF 的二进制，**不使用 JSON/base64/multipart**；以下头必须齐全：

| 头 | 内容 |
| --- | --- |
| `Authorization` | 独立 Muse Bearer 密钥 |
| `Content-Type` | `application/pdf` |
| `X-Muse-Doi` | 领取响应的规范 DOI |
| `X-Muse-Task-Id` | 领取响应的 taskId |
| `X-Muse-Lease-Id` | 领取响应的 leaseId |

原件范围 50 KiB–20 MiB。网站核对传输长度、SHA256、PDF 首尾和存储回读后先进入私有候选区，返回 `verified:false`。不要把这一步当作全文已可下载。网站独立任务每小时第 23 分钟核验候选；实际 GitHub 排队会增加等待时间。两种解析器分别检查所有页面并渲染，确认首页题名及正文任一页的 DOI（最多 200 页）。通过后网站才显示下载按钮，失败显示待核验。

## 读者使用

启用配置后，原“获取全文”入口自动进入 Muse 任务页。网站只读取官方 DOI 元数据、写入待办；Muse 在获授权执行时领取。重复读者请求复用同一任务；已经可用的 PDF 直接下载。公开状态响应不包含密钥、租约、私有 Drive ID、正文或机构会话。PDF 仍需原全文口令，普通 GET 不返回文件。

没有在此环境代建 Muse cron；本次同步也不创建或启用。上线代码或空队列核验成功不能证明 Muse 私密配置、真实领取或真实回传已完成。

## 样本与正式归档边界

本次样本 DOI `10.1016/j.jacc.2024.02.026`、题名 *The Natural History of Atrial Functional Mitral Regurgitation*。Muse Drive 原件 598119 字节，SHA256 `1a0bf6de7ddc5aa9711d8e280b5fa98b72957d040d4858548140131f03f88af5`，13 页核验通过。原 AI- 库既有副本 598792 字节，SHA256 `e09bac70ec8e828f7927c36a724c59dd29114f6f6a397a4d136af4fe498024b1`；两份 13 页逐页正文和渲染像素一致，字节不同。保留两份原件，网站优先复用既有 GitHub 副本，不覆盖原库。

`editorial/fulltext-imports.json` 固定原 GitHub commit、DOI、校验值；独立导入工作流重新读取该 commit 母索引和真实 PDF/LFS 对象，并在网站缓存回读成功后确认。不会调 Muse、OA、出版社或 GitHub/Drive 写接口。

Muse「Muse 文献收件箱」是私有收件箱，不是正式 Drive「mac文献-三端同步」。网站可下载只说明网站缓存核验成功；不等于原 20 列母索引、Macmini、GitHub、正式 Drive 全部归档。所有 API 保持 `archive.complete:false`；Muse 的 Drive 上传仅记为 `reported`。正式三端工作继续按原归档所有者与核验流程执行，本接入不删除文件、不切换归档所有者、不新增原库下载消费者。

## 2026-11-12 任务页与任务 JSON 的状态字段

读者看到的全文任务只有三步：**排队下载 → 已收到，核验中 → 可阅读**；出错时停在失败那一步（未能获取 / 核验未通过）。任务页（`/api/muse/request?doi=…` 的 HTML）每个状态只有一句话、一个预计时间和一个主按钮；失败原因代码、状态机内部值和「最近更新」包在 `<!--han-->` 块里，非维护者模式的响应里由 Worker 剥掉。页面不再让读者「回到网站搜索」。

任务 JSON（`/api/library?doi=`、`/api/muse/request` 的 `job`）新增三个字段，原有字段不变：

- `verificationMode`：核验中才有。`immediate` 表示 Worker 配置了 `MUSE_REVIEW_DISPATCH_TOKEN` 且收到不足 10 分钟，预计几分钟内；`hourly` 表示即时触发没有配置或没赶上，要等每小时批次（GitHub 定时任务实测常晚到 5–9 小时）。
- `verificationExpectedAt`：仅 `immediate` 时有，收到时间加 3 分钟的 ISO 时间。
- `sourceKind`：`reader_upload`、`open_access` 或 `download`（下载端或机器上传），不暴露具体调用方名称。

页面上不显示按定时推算的具体钟点，也不承诺时间：即时核验写「通常几分钟内完成」，超过 10 分钟没核验完就改成「正在等待下一轮核验，可能需要数小时」。
