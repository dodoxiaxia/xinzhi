# 心知｜心血管与AI医疗文献学习站

公开网站：https://learn.dryz.info/ 。实际发布版本与结果以 `state` 分支（本仓库公开，state 也公开）的 `docs/deployment-status.json` 和相应 GitHub Actions 为准。**维护者与 Agent 先读 [AGENTS.md](AGENTS.md)**（架构、构建、测试、约定、术语），文档目录见 [docs/README.md](docs/README.md)；[当前交付状态](docs/archive/当前交付状态.md) 等交接记录已归档，只作历史证据。

v14.4 工作流修复（state 保存不再回滚整日成果、定时快刷补中文标题、每日精选排除来信）与首屏瘦身、卡片改版见 [v14.4 优化与发布](docs/archive/v14.4优化与发布-20261010.md)。

最新跨对话同步、外部状态边界及未完成事项见 [云端协同同步总账（2026-10-10）](docs/云端协同同步总账-20261010.md)；外部依赖、10/10 故障与修复见 [运行依赖与故障复盘](docs/运行依赖与故障复盘-20261010.md)。完整手册提供 [Markdown](docs/使用说明.md)、[离线 HTML](docs/使用说明.html) 和 [PDF](docs/使用说明.pdf)（截图为 2026-10-12 界面简化之前的版本，待界面定稿后重新导出；含截图压缩包已不再提交，需要时用 `docs/manual-tools/export_user_manual.py` 生成）。Muse 当前对接见 [Muse 网站接入](docs/Muse网站接入.md)，下载端定时任务尚未创建。

## 阅读和内容范围

每日精选、每周精读、文献雷达、文献库构成四个主要栏目。雷达近14天自动聚合，文献库本版获批静态题录为1,268条，不代表已读全文。原摘要、未经核对AI速览、摘要核对导读和全文精读分别标记；导读未经医生终审。AI 全文精读每天目标更新 12 篇（仓库变量 `XINZHI_DEEP_READING_TARGET` 可调），展示实际完成数量与历史记录，明确标注未经人工审核；原人工精读示范保留。运行与证据范围见 [每日全文精读](docs/每日全文精读.md)。

按刊关注、可读内容筛选和中文检索帮助查新；关注与晨会单仅存当前浏览器。内部共读文档只有指定账号可访问。

使用方法见 [使用说明](docs/使用说明.md)；本轮问题与后续路线见 [v7优化核验](docs/archive/v7优化核验与后续路线.md)。

## 私有GitHub文献来源

用户已授权将定时更新的私有文献库 `dodoxiaxia/AI-` 用作后台来源，并选择输入共享口令后下载 PDF。文献库下载接口按公开文献 ID 精确匹配 DOI，无 DOI 时匹配唯一的相同题名，服务端校验口令与单篇文件后供下载；官网原文入口保留。云端须配置 GitHub 只读凭据并启用下载开关。见 [PDF下载接入](docs/PDF下载接入.md)；历史索引接入和本机缓存说明见 [GitHub接入说明](docs/GitHub文献库接入.md)。

v14.1 新增按 DOI 获取全文与补录：准确 DOI 先跨栏目精确查重，输入全文口令后才查 GitHub 或开放全文来源。补充题录和已取得的 PDF 保存在现有受保护存储中，页面合并显示，日常构建不覆盖补录记录。无可用 PDF 时明确标为待补全文，不改变既有导读审核状态。见 [DOI 按需全文与补录](docs/DOI按需全文与补录.md)。

v14.2 的持久全文队列由独立任务开发，原发布在调度器权限处失败，尚未上线。v14.2.1 候选将网站 UI 发布与调度器部署解耦：不更新 Cloudflare 调度器，队列默认关闭，沿用输入全文口令后的即时获取和已存文件下载。后台代码与记录保留，须完成独立验收后才启用；不承诺关页后继续下载或三端归档。周榜24篇仍显示真实待生成状态，题录入库不代表中文解读已齐；详见 [解耦候选说明](docs/archive/ui-release-decoupling-20261007.md)。

v14.3.2 增加汉堡登录与 DOI 全文入口（2026-10-12 起仅维护者可见，含阅读台与下载/获取全文页面：在本浏览器访问一次 `?maintainer=1` 开启（同时写入 `xz_maintainer` cookie 供服务端页面识别），`?maintainer=0` 关闭），以及默认关闭的原 Grok Bot Webhook 派发/结果回传。配置后缺全文时才触发原归档流程；上传回传经指定 GitHub 提交的母索引与文件回读核验后开放下载。Mac/Drive 报告单独记录，正式三端完成仍需原归档证据。真实 Routine 尚未配置，部署状态以最新 Actions/state 为准；配置与会话策略见 [汉堡与 Grok 全文接入](docs/汉堡与Grok全文接入.md)。

## 本地核验与公开构建

v14.1.1 将审核后的公开题录快照接入发布：恢复 `state` 后先运行 `scripts/apply_public_library.py`，再刷新与构建；构建守卫阻止旧状态覆盖已批准条目。快照保留原 1219 个 ID，新增 49 条至 1268 条。后续索引更新必须一并交付审核后的快照与 manifest，不能只提交同步脚本。发表日期精度与全文可用性分别记录，题录入库不代表全文已核验。

当前源码与数据位于本目录。不要从早期导入脚本重建私人文献索引来覆盖既有公开范围，不要恢复旧前端模板。

```sh
python3 -m pip install -r requirements-ci.txt
python3 -m unittest discover -s scripts -p 'test_*.py'
node scripts/test_reading_logic.cjs
node scripts/test_edge_worker.cjs
node scripts/test_doi_library_worker.cjs
node scripts/test_grok_fulltext.cjs
node scripts/test_fulltext_jobs.cjs
node scripts/test_doi_library_ui.cjs
node scripts/test_study_services.cjs
node scripts/test_study_ui.cjs
python3 scripts/apply_public_library.py
python3 scripts/build_public.py
python3 scripts/package_release.py
```

构建使用公开字段白名单，精选独立归档，若旧精选消失、缺元数据、存在私有路径或多余公开文件则停止。模型流程及小批量预算见交接和 [AI速览说明](docs/AI速览方案B.md)。GLM初稿成功不等于来源核对或公网发布。

完整恢复 state 后可预览公开文件（含按月加载的全文精读分片）：

```sh
python3 -m http.server 8765 --bind 127.0.0.1 --directory public
```

本地预览为 http://127.0.0.1:8765/ 。

## 部署边界

v13.6 在阅读抽屉增加“研究结构与全文核对”，晨会清单增加明确选择 2–4 篇的“逐篇证据对照”。仅处理服务器取得的公开摘要，展示逐字引文及缺项；打开页面和选择只读缓存，点击生成才调用模型。模型生成与中文语义仍需回查原文，不能当作全文精读或质量评审。运行配置、缓存、次数限制与连接诊断见 [AI 服务说明](docs/AI解读部署说明.md)。

GitHub Actions 构建后将九个固定公开文件，以及按月的全文精读分片，发布到 Cloudflare Pages 现有 `dryz-xinzhi` 项目 Production：index.html、public.js、radar.js（365 天雷达存档，按需加载）、feed.xml（近 7 天每日精选 RSS）、style.css、icon.png、demo-reading.html（示范精读，按需加载）、_headers、_worker.js，外加 `shards/readings-年-月.内容哈希.js`（打开该月精读时才加载）。手动发布也必须用同一白名单包。构建会按单文件 25 MiB 上限检查体积，70% 警告、90% 停止。不上传项目根目录、PDF、数据库、.local、凭据、原私人索引或内部记录。Pages 发布成功和公网页面核验分别记录；失败保留上次有效站点与 state。缺完整摘要缓存时构建停止，不能用题录版覆盖已有摘要。

界面及聚合思路参考 https://github.com/KKKKhazix/AIHOT ，原参考快照589f79eff09470b31ba8a7f1d9eb62d36ff2be6c；未复制其品牌与后端代码。原文版权归各来源所有。
