-- D1 PDF 下载按人审计表结构（pdf_download_audit）
--
-- 说明：
-- 1. 由独立的 D1 绑定变量 env.PDF_AUDIT_DB 使用；可与 AI_BUDGET_DB、LIBRARY_DB 共用同一物理 D1 数据库，
--    但使用独立表 pdf_download_audit（与 ai_budget_ledger、kv_mirror 互不干扰）。
-- 2. 隐私与最小化约定：
--    - email_hash：仅在 Cloudflare Access JWT RS256 验签通过后，写入
--      SHA-256(AUDIT_HASH_SALT + '\0' + email.trim().toLowerCase()) 十六进制前 24 位；
--      未验签或匿名请求固定记为 'anon'，绝不存储明文邮箱，也绝不哈希未验签的声明头。
--    - paper_key：优先记 'doi:' + 规范化 DOI，无 DOI 时记 'id:' + 公开文献 ID，参数无效时记 'unknown'；
--      不记录私有路径、仓库文件名或文献标题。
--    - ua_hash：仅在存在 User-Agent 且 AUDIT_HASH_SALT 已配置时，写入
--      SHA-256(AUDIT_HASH_SALT + '\0ua\0' + ua) 十六进制前 12 位；不记录 IP 地址或 User-Agent 明文。
-- 3. 建议保留期：180 天至 365 天。本仓库暂不实现自动删除或定时清理任务，需定期清理时由维护者手工执行条件 DELETE。
-- 4. 执行方式：本仓库和 CI 不自动执行本文件，只能由维护者上线前人工通过 Wrangler 执行：
--      wrangler d1 execute <database-name> --remote --file d1/pdf_download_audit.sql
--    请勿在未授权情况下对生产数据库执行写入。
-- 5. 幂等性：所有建表与建索引语句均使用 IF NOT EXISTS，可安全重复执行。

CREATE TABLE IF NOT EXISTS pdf_download_audit (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts_utc_ms   INTEGER NOT NULL,
  email_hash  TEXT NOT NULL,
  paper_key   TEXT NOT NULL,
  result_code TEXT NOT NULL,
  entry_type  TEXT NOT NULL,
  ua_hash     TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS pdf_download_audit_ts_idx ON pdf_download_audit (ts_utc_ms);
CREATE INDEX IF NOT EXISTS pdf_download_audit_email_ts_idx ON pdf_download_audit (email_hash, ts_utc_ms);
CREATE INDEX IF NOT EXISTS pdf_download_audit_paper_ts_idx ON pdf_download_audit (paper_key, ts_utc_ms);
CREATE INDEX IF NOT EXISTS pdf_download_audit_result_ts_idx ON pdf_download_audit (result_code, ts_utc_ms);
