# 全文 PDF 下载接入（政策 B：Access 实名鉴权 + D1 审计）

> 政策 B 更新：站内 PDF 下载已由早期共享口令收口为 **Cloudflare Access 实名登录 + `ACCESS_ALLOWED_EMAILS` 白名单 + D1 按人审计（`PDF_AUDIT_DB`）**。300 秒签名短链（`PDF_SIGNED_LINK`）已永久下线；公开页不再展示站内下载入口（`LIBRARY.pdfIds` 固定为空数组 `[]`），仅保留出版社/DOI 官网链接。完整手工上线与回滚步骤见 [上线清单-全文PDF政策B](上线清单-全文PDF政策B.md)。

## 下载流程与鉴权边界

- **公开访客视图**：静态页面与公开文献库仅提供出版社/DOI 原文链接（如 `官网原文 ↗`），提示「公开页仅提供出版社链接；需实名登录后下载站内全文 PDF。」不渲染“下载 PDF”按钮、“可下载”徽标或口令表单。
- **维护者/内部成员视图（`?maintainer=1`）**：仅作界面显示开关（非权限控制），为符合条件的文献渲染「内部下载」链接，直接跳转 `/api/pdf?id=公开文献ID` 或 `/api/fulltext?doi=规范化DOI`。
- **服务端强制 fail-closed 鉴权与审计**：
  - 访问 `/api/pdf`、`/api/fulltext`（`GET` / `POST`）及带下载参数的 `/api/acquire?download=1` 时，Worker 优先验证 Cloudflare Access JWT（`cf-access-jwt-assertion` RS256 验签 + `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` + `ACCESS_ALLOWED_EMAILS` 白名单），未配置、未登录或验签失败一律返回 `403 login_required`，已验签但不在名单内返回 `403 access_denied`（在 `handlePdf` 中该检查位于 `PDF_LIBRARY` 查找之前，防止匿名探测 ID）。
  - 每次成功下载与被拒请求均通过 `PDF_AUDIT_DB` 与 `AUDIT_HASH_SALT` 写入 `pdf_download_audit`（见 `d1/pdf_download_audit.sql`）；`email_hash` 仅存已验签邮箱的 24 位加盐 SHA-256 短哈希（匿名记 `'anon'`），不存明文邮箱、不存 IP。审计未配置或 D1 写入失败一律 fail-closed 返回 `503 audit_unavailable`，绝不输出 PDF 字节。
  - `POST` 请求继续保留同源/Fetch-Site 检查。
- **口令过渡开关与同一步拆除说明**：
  - 变量 `PDF_PASSPHRASE_ROLLBACK` 仅作上线切换极端应急过渡，**默认关闭**。只有当 `!accessConfig(env).configured` 且 `PDF_PASSPHRASE_ROLLBACK === 'true'` 时，才临时回退到旧共享口令 `PDF_DOWNLOAD_PASSPHRASE` 表单/校验；**一旦 Access 三项变量配置完整，即使设置该开关也绝不接受口令**。
  - 在上线政策 B 的**同一步**，必须在 Cloudflare Production 环境中关闭并删除 `PDF_SIGNED_LINK`、删除 Secret `PDF_DOWNLOAD_PASSPHRASE`，并移除过渡开关 `PDF_PASSPHRASE_ROLLBACK`。

服务端只接受现有文献库中的 ID，按 DOI 精确匹配；无 DOI 时仅接受唯一的完全相同题名（忽略大小写和连续空白），不用模糊匹配。有 DOI 的条目不回退到题名。索引和单篇 PDF 固定在同一 GitHub commit。匹配歧义、异常校验记录、非 PDF 或缺少全文时拒绝下载并提示官网入口。下载响应为 `application/pdf` 与 attachment，支持中文文件名，并禁止缓存（`Cache-Control: private, no-store`）。

2026-11-13 起，Worker 的内部白名单 `PDF_LIBRARY` 只给“在索引里恰好对上 1 个可用文件”的文献（同一 SHA256 的多行视为同一文件）：构建读取仓库内的 `config/pdf_index_keys.json`（索引每行 DOI 与题名的哈希，不含题名、路径和校验值，构建本身没有访问 AI- 的权限，也没有新增 Secret）。政策 B 下公开包 `LIBRARY.pdfIds` 已置空，但 `_worker.js` 注入的 `PDF_LIBRARY` 与 `SCOPE_UNCERTAIN_LIST` 仍由 `config/pdf_index_keys.json` 严格限制，用于服务端对内部 Access 用户的精确匹配和范围控制。题名比对另外忽略一份明确列出的栏目前缀（`edge/src/00-header-pdf.js` 的 `PDF_COLUMN_PREFIXES`，目前只有 `AI IN MEDICINE`：全大写、后接一个空格才会去掉），去掉后仍须唯一匹配；Python 端 `scripts/pdf_identity.py` 直接读取同一份常量，`test_public_build.py` 用 node 逐项对照两端的归一化结果。AI- 索引新增 PDF 后，维护者在有 AI- 读权限的 `gh` 登录下运行 `python3 scripts/refresh_pdf_index_keys.py` 更新快照并走 PR；快照超过 14 天构建日志会提醒（本轮政策 B 上线不刷新该快照）。

### 「文件类别」列

AI- 索引可以带一列「文件类别」，取值为“正文”“补充材料”“译本”；其他值或空表示未判定。这一列是可选的，旧索引没有它也照常使用（Worker 的必需列检查不含它）。按 DOI 或题名规则匹配出的行按下面的规则选文件（单元格首尾空白忽略）：

1. 匹配出的行「文件类别」全部为空，或索引没有这一列：完全按原规则处理（唯一一行，或多行但 SHA256 相同）。
2. 只要其中任何一行「文件类别」非空，就只取类别恰好为“正文”的行：取到一行，或多行但 SHA256 完全相同，就下载它，其余行（补充材料、译本、空、未知值如“待定”）一律忽略；没有任何“正文”行，或多个“正文”行 SHA256 不同，仍返回 409 `pdf_ambiguous`。
3. 只匹配到一行、且它的类别非空又不是“正文”，也返回 409 `pdf_ambiguous`，不会把补充材料或译本当成文章正文发出。只匹配到一行且类别为空或为“正文”，照旧下载。

列名和“正文”取值是 `edge/src/00-header-pdf.js` 的 `PDF_CATEGORY_COLUMN`、`PDF_CATEGORY_MAIN`，选行逻辑在 `pdfSelectRows`。`scripts/pdf_identity.py` 读取同样的常量；快照 `config/pdf_index_keys.json` 因此升为 schema 3，每行 `[doi_hash, title_hash, file_key, category]`，category 为 `''`（类别为空或无此列）、`m`（正文）或 `x`（其他类别），只接受 schema 3。`scripts/test_pdf_category_parity.py` 用同一批合成用例对照 Python 的按钮判断与 Worker 的实际下载结果，两边不一致即失败。

合并顺序：先合并 AI- 仓库给索引加「文件类别」列的 PR，再用 `scripts/refresh_pdf_index_keys.py` 重新生成 schema 3 快照，并与本仓库的这次改动一起合并。本仓库的构建只接受 schema 3 快照，旧的 schema 2 快照会让构建报错停止。

公开六文件包不含 PDF、GitHub 凭据、私有路径或原始索引。构建只向 Worker 注入已公开文献 ID、DOI 与题名的对应表。GitHub 文件通过服务端读取，凭据不传给浏览器。

v14.1 增加独立的[按 DOI 获取与补录](DOI按需全文与补录.md)。在政策 B 下，带下载参数的 `/api/acquire?download=1` 与 `/api/fulltext?doi=…` 同样收口为 Cloudflare Access 实名鉴权与 D1 审计；补录题录与文件继续保存到受保护的 `QL_KV` 存储中，浏览器只收到安全题录。

下载要求索引提供合法 SHA-256，并同时核对实际文件大小、PDF 文件头与 Git blob 指纹。云端单篇上限 20 MiB、本地上限 50 MiB；超过上限时提示使用官网入口。

## 签名下载链接（已永久下线）

- 300 秒签名短链（原 `PDF_SIGNED_LINK` / `link=1` / `t=`）已在政策 B 中永久下线，对应签发与校验代码已移除。
- Worker 不再读取 `PDF_SIGNED_LINK`，`GET /api/ai?task=status` 不再输出 `pdfSignedLink`；任何带 `link` 或 `t` 查询参数的 `/api/pdf`、`/api/fulltext` 请求一律直接返回 `404 pdf_link_disabled`。
- 上线政策 B 的同一步须在控制台删除 `PDF_SIGNED_LINK` 变量。

## Cloudflare Pages 配置

在现有 `dryz-xinzhi` 项目配置以下运行时绑定、环境变量与 Secret（这是 Pages Worker 的运行时配置，不是 GitHub Actions 模型配置；真实值不写入仓库）：

| 名称 | 用途 |
|---|---|
| `PDF_DOWNLOAD_ENABLED` | 配置完成后设置为 `true` |
| `GITHUB_LIBRARY_TOKEN` | Secret；仅私有 `dodoxiaxia/AI-` 的 Contents 只读权限 |
| `PDF_GITHUB_COMMIT` | 可选，40 位固定 commit；省略时读取 main 的当前 commit |
| `ACCESS_TEAM_DOMAIN` | Cloudflare Zero Trust 团队域名，用于验签 `cf-access-jwt-assertion` |
| `ACCESS_AUD` | Cloudflare Access 应用的 Audience (AUD) Tag |
| `ACCESS_ALLOWED_EMAILS` | 允许下载站内全文 PDF 的成员邮箱白名单（逗号、分号或空白分隔；留空全员拒绝） |
| `PDF_AUDIT_DB` | D1 绑定；指向建有 `pdf_download_audit` 表（`d1/pdf_download_audit.sql`）的 D1 数据库 |
| `AUDIT_HASH_SALT` | **必需** Secret；用于对已验签邮箱与 User-Agent 计算不可逆加盐短哈希 |
| `PDF_PASSPHRASE_ROLLBACK` | 可选过渡回滚开关，默认关；仅在 Access 未配置完整且显式设为 `true` 时作应急过渡，上线完成同一步须删除 |
| `PDF_DOWNLOAD_PASSPHRASE` | 旧共享口令 Secret；**上线政策 B 同一步须删除**（不再接受共享口令） |

下载端点必须配置 Cloudflare Access 应用保护（覆盖 `/api/pdf*`、`/api/fulltext*` 及对应内部入口，且 **`*.pages.dev` 默认域名必须同步受 Access 保护或关闭**，同时确认未误拦公开页面与只读 `/api/ql`、`/api/ai` GET 缓存）。具体操作与灰度验收见 [上线清单-全文PDF政策B](上线清单-全文PDF政策B.md)。

GitHub 只读凭据通过 GitHub/Cloudflare 的受保护界面配置，不写入聊天、仓库或静态文件。缺少下载开关、GitHub 凭据、Access 配置或 D1 审计绑定时均 fail-closed 拒绝下载。

### 创建并安装只读凭据

1. 打开[已预填的 GitHub fine-grained token 创建页](https://github.com/settings/personal-access-tokens/new?name=xinzhi-pdf-readonly&description=Read%20PDF%20library%20for%20dryz-xinzhi%3B%20select%20only%20dodoxiaxia%2FAI-.&target_name=dodoxiaxia&expires_in=90&contents=read)。模板设置资源所有者 `dodoxiaxia`、有效期 90 天和 `Contents: Read-only`。GitHub 不支持通过该模板预选单个仓库，仍需在页面选择 **Only select repositories**，并只选 **AI-**。`Metadata: Read-only` 自动附带，不添加其他权限。确认后点击 **Generate token**。
2. 在 [Cloudflare Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages) 打开 `dryz-xinzhi`，进入 **Settings → Variables and Secrets**，选择 **Production** 环境。
3. 新增 `GITHUB_LIBRARY_TOKEN`，将刚生成的令牌直接粘贴到该界面，选择 **Encrypt / Secret** 后保存；不要通过聊天、源码、普通文本变量或 workflow 输入传递令牌。当前方案不需要在 GitHub Actions 中另存这份令牌。
4. 在同一环境完成 `PDF_DOWNLOAD_ENABLED=true`、`PDF_AUDIT_DB`（Bindings）、`AUDIT_HASH_SALT`（Secret）、`ACCESS_TEAM_DOMAIN`、`ACCESS_AUD`、`ACCESS_ALLOWED_EMAILS` 配置，并在同一步删除 `PDF_SIGNED_LINK`、`PDF_DOWNLOAD_PASSPHRASE` 与 `PDF_PASSPHRASE_ROLLBACK`。Preview 环境不自动复制这些配置。
5. 保存配置后，通过现有 `daily-refresh` 发布流程部署包含政策 B 的版本。部署后按 [上线清单-全文PDF政策B](上线清单-全文PDF政策B.md) 逐项验证匿名拒放、未在名单拒放、短链参数拒放与实名下载及 D1 审计行写入。

配置入口与权限依据：[GitHub 令牌和模板说明](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)、[Cloudflare Pages 变量与 Secret 说明](https://developers.cloudflare.com/pages/functions/bindings/#secrets)。

## 本地使用与验证

运行 `python3 service/server.py` 启动本地编辑台服务（仅本地使用）。

针对性检查：

```sh
python3 -m unittest discover -s scripts -p 'test_github_library.py'
python3 -m unittest discover -s scripts -p 'test_public_build.py'
python3 -m unittest service.tests.test_service
node scripts/test_reading_logic.cjs
node scripts/test_pdf_worker.cjs
node scripts/test_pdf_access_audit.cjs
node scripts/test_edge_worker.cjs
python3 scripts/build_public.py
python3 scripts/package_release.py
```

上线后确认匿名与未授权账号一律拒绝、短链参数返回 `404 pdf_link_disabled`、白名单实名账号可保存 PDF 且 D1 `pdf_download_audit` 准确落库；缺少全文、校验异常和服务端凭据缺失须给出明确提示。保持现有唯一发布流程，不另建自动化。

## 历史验证记录（2026-10-07 共享口令版，已由政策 B 替代）

之前已实际从私有 GitHub 固定 commit `7d1d0fac70a2c4e866068d941c4c34e85d7163f9` 取得截图中 `10.1136/bmjdh-2026-000098` 的 PDF，700,176 字节，首页题名、DOI、文件头、Git blob 和索引 SHA-256 校验通过。仅验证文件对应与完整性，不代表新增全文医学审查。

本次口令版本验证结果：

- 203 项脚本测试、38 项本地服务测试及三组 Node 检查通过，涵盖正确/错误口令、空表单、过大或重复字段、跨来源提交、默认摘要与服务端覆盖值，以及原 PDF 完整性流程。
- Chromium 在 390px 窗口打开口令表单，错误口令返回空白重输表单；输入本次指定口令后实际保存 BMJ PDF，700,176 字节，SHA-256 与上述 GitHub 校验记录一致，URL 不含口令。
- 真实浏览器检查发现并修复表单来源策略：初次与重输表单使用 `Referrer-Policy: same-origin`，确保浏览器正确提交同源 Origin；仍拒绝 `Origin:null`。
- 构建和打包通过，公开目录恰好六文件，保留文献库 1,219 条与已有 12 篇导读，静态目录没有 PDF。

## 生产上线验收（2026-10-07）

- 已合并 [下载功能 PR #1](https://github.com/dodoxiaxia/xinzhi/pull/1)，保留主分支的新 study/compare 功能；合并后原 Worker、研读服务与 UI、PDF、阅读逻辑、公开构建和打包检查通过。
- 部署代码为 `b4808cd41afaa345c8a50c23e7564c43779f7708`。[daily-refresh 发布记录](https://github.com/dodoxiaxia/xinzhi/actions/runs/37593501961)的 Cloudflare 发布与 state 保存步骤均成功。生产包仍为六文件，包含 1,219 条文献与 12 篇已核对导读，不包含私有 PDF 或 GitHub Secret。
- [生产文献库](https://learn.dryz.info/?mode=library)中的下载按钮可打开真实口令页。GET 返回 200、`no-store`、`Referrer-Policy: same-origin`；错误口令 POST 返回 403；正确口令返回 200、`application/pdf`、attachment 与 `private, no-store`。
- Chromium 在 390×844 窗口从文献库搜索结果点击“下载 PDF”，错误口令可重新输入；正确口令实际保存 `Contested futures of AI ethics for global population health.pdf`，700,176 字节，SHA-256 为 `73ab73688db1e860879df3ab0f66ec9f5d3b9bd04ac57b0ca004407dcc32b532`，与此前 GitHub 核验记录一致。下载 URL 仅含公开文献 ID。
