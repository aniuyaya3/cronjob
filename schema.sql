-- Auto-access-system / Cloudflare Workers 版 D1 schema
-- 执行：npx wrangler d1 execute <你的库名> --remote --file=schema.sql
-- 提示：新版本 Worker 首次请求会自动建表，这一步可以跳过

CREATE TABLE IF NOT EXISTS urls (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  url        TEXT    NOT NULL,
  name       TEXT    NOT NULL,
  type       TEXT    NOT NULL DEFAULT '24h_2m',
  active     INTEGER NOT NULL DEFAULT 1,
  last_run   INTEGER NOT NULL DEFAULT 0,   -- 上次访问时间(ms)
  next_run   INTEGER NOT NULL DEFAULT 0,   -- 下次应访问时间(ms)，调度索引用
  last_alert INTEGER NOT NULL DEFAULT 0,   -- 上次 TG 告警时间(ms)，用于冷却
  created_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_urls_active ON urls(active, type);
CREATE INDEX IF NOT EXISTS idx_urls_next ON urls(active, next_run);

CREATE TABLE IF NOT EXISTS logs (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  url       TEXT    NOT NULL,
  status    TEXT,
  type      TEXT,
  ts        INTEGER NOT NULL,              -- 毫秒时间戳，用于排序/清理
  timestamp TEXT    NOT NULL,              -- 前端展示用 'YYYY-MM-DD HH:mm:ss' (Asia/Hong_Kong)
  error     TEXT
);

CREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(ts DESC);

CREATE TABLE IF NOT EXISTS config (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
