-- Auto-access / 站点监控 · D1 schema
-- 用法：npx wrangler d1 execute <库名> --remote --file=schema.sql
-- 说明：Worker 首次请求会自动建表（ensureSchema），这一步只是保险，可跳过。

CREATE TABLE IF NOT EXISTS monitors (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT    NOT NULL,
  url           TEXT    NOT NULL,
  method        TEXT    NOT NULL DEFAULT 'GET',
  cron          TEXT    NOT NULL DEFAULT '*/5 * * * *',
  timezone      TEXT    NOT NULL DEFAULT 'Asia/Shanghai',
  schedule_json TEXT    NOT NULL DEFAULT '{}',
  timeout       INTEGER NOT NULL DEFAULT 15,
  expect_status TEXT    NOT NULL DEFAULT '2xx',
  keyword       TEXT,
  retry_count   INTEGER NOT NULL DEFAULT 0,
  retry_interval INTEGER NOT NULL DEFAULT 3,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  enabled       INTEGER NOT NULL DEFAULT 1,
  alert         INTEGER NOT NULL DEFAULT 1,
  trigger_mode  TEXT    NOT NULL DEFAULT 'cronjob',
  job_missing   INTEGER NOT NULL DEFAULT 0,
  imported      INTEGER NOT NULL DEFAULT 0,
  job_id        INTEGER,
  last_ts       INTEGER NOT NULL DEFAULT 0,
  last_ok       INTEGER,
  last_status   INTEGER,
  last_duration INTEGER,
  last_error    TEXT,
  last_alert    INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_monitors_enabled ON monitors(enabled);

CREATE TABLE IF NOT EXISTS checks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  monitor_id INTEGER NOT NULL,
  ts         INTEGER NOT NULL,
  ok         INTEGER NOT NULL,
  status     INTEGER,
  duration   INTEGER,
  error      TEXT,
  source     TEXT
);

CREATE INDEX IF NOT EXISTS idx_checks_mid_ts ON checks(monitor_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_checks_ts ON checks(ts DESC);

CREATE TABLE IF NOT EXISTS config (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
