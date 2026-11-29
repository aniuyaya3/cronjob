/**
 * Auto-access / Uptime 监控 —— Cloudflare Workers 版
 *
 * 调度：cron-job.org REST API（每任务独立 cron，时间自定义）
 * 检查：cron-job.org 定时请求本站 /api/hit，Worker 去抓目标站并记录
 * 展示：uptime-kuma 风格状态页（心跳条 / uptime% / 响应时间）
 */

import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';

import { buildSchedule, stringifyCron, describeCron, cronMatches, CronError } from './schedule.js';
import { createClient, buildJobPayload, buildDirectPayload, hasCronApi, CronApiError } from './cronapi.js';
import { runCheckWithRetry, recordCheck } from './check.js';
import { loadStats, cleanupChecks } from './stats.js';
import { readLegacyUrls } from './legacy.js';

const app = new Hono();

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_LOGIN_FAILS = 5;
const LOGIN_LOCK_MS = 5 * 60 * 1000;
const ALERT_COOLDOWN_MS = 10 * 60 * 1000;
const DEFAULT_TZ = 'Asia/Shanghai';

// 触发方式：cronjob = cron-job.org 外部调度；cf = Worker 内部 Cron Trigger
const TRIGGER_CRONJOB = 'cronjob';
const TRIGGER_CF = 'cf';
// 外部托管：远端 job 直接打目标站，本站只纳管不改写（也记录不到结果）
const TRIGGER_EXTERNAL = 'external';
// 单次 tick 最多并发检查多少个 CF 任务，避免撑爆一次 scheduled 调用
const CF_MAX_PER_TICK = 20;
// 清理 + 自动同步（每天各一次，走同一条每分钟的 tick）
const CLEANUP_CRON = '0 4 * * *';
const SYNC_CRON = '0 3 * * *';

const encoder = new TextEncoder();

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

function hkString(ts = Date.now()) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

function b64urlEncode(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function safeEqual(a, b) {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(String(a ?? ''))),
    crypto.subtle.digest('SHA-256', encoder.encode(String(b ?? ''))),
  ]);
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

async function hmacSign(secret, message) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return b64urlEncode(new Uint8Array(sig));
}

function sessionSecret(env) {
  return env.SESSION_SECRET || 'insecure-dev-secret-change-me';
}

/** 每个监控项一个不可猜测的 hit key，不需要存库，轮换 SESSION_SECRET 即全部失效 */
async function hitKeyFor(env, id) {
  const full = await hmacSign(sessionSecret(env), `hit.${id}`);
  return full.slice(0, 24);
}

async function makeSessionToken(env) {
  const exp = Date.now() + SESSION_TTL_MS;
  const sig = await hmacSign(sessionSecret(env), `session.${exp}`);
  return `${exp}.${sig}`;
}

async function verifySessionToken(env, raw) {
  if (!raw || typeof raw !== 'string') return false;
  const idx = raw.lastIndexOf('.');
  if (idx <= 0) return false;
  const exp = Number(raw.slice(0, idx));
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const expect = await hmacSign(sessionSecret(env), `session.${exp}`);
  return safeEqual(raw.slice(idx + 1), expect);
}

/* ------------------------------------------------------------------ *
 * config 表
 * ------------------------------------------------------------------ */

async function cfgGet(env, key, def = null) {
  const row = await env.DB.prepare('SELECT value FROM config WHERE key = ?').bind(key).first();
  if (!row) return def;
  try {
    return JSON.parse(row.value);
  } catch {
    return row.value;
  }
}

async function cfgSet(env, key, value) {
  await env.DB.prepare(
    'INSERT INTO config (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  )
    .bind(key, JSON.stringify(value))
    .run();
}

/* ------------------------------------------------------------------ *
 * 自动建表
 * ------------------------------------------------------------------ */

let schemaReady = null;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS monitors (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_monitors_enabled ON monitors(enabled)`,
  `CREATE TABLE IF NOT EXISTS checks (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    monitor_id INTEGER NOT NULL,
    ts         INTEGER NOT NULL,
    ok         INTEGER NOT NULL,
    status     INTEGER,
    duration   INTEGER,
    error      TEXT,
    source     TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_checks_mid_ts ON checks(monitor_id, ts DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_checks_ts ON checks(ts DESC)`,
  `CREATE TABLE IF NOT EXISTS config (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
];

/** 老库补列：SQLite 没有 ADD COLUMN IF NOT EXISTS，只能先查 PRAGMA */
async function ensureColumn(env, table, column, ddl) {
  const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
  if (!(results || []).some((c) => c.name === column)) {
    await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${ddl}`).run();
  }
}

async function ensureSchema(env) {
  if (!env.DB) return;
  if (!schemaReady) {
    schemaReady = (async () => {
      await env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql)));
      await ensureColumn(env, 'monitors', 'trigger_mode', "trigger_mode TEXT NOT NULL DEFAULT 'cronjob'");
      await ensureColumn(env, 'monitors', 'job_missing', 'job_missing INTEGER NOT NULL DEFAULT 0');
      await ensureColumn(env, 'monitors', 'imported', 'imported INTEGER NOT NULL DEFAULT 0');
      await ensureColumn(env, 'monitors', 'retry_count', 'retry_count INTEGER NOT NULL DEFAULT 0');
      await ensureColumn(env, 'monitors', 'retry_interval', 'retry_interval INTEGER NOT NULL DEFAULT 3');
      await ensureColumn(env, 'monitors', 'sort_order', 'sort_order INTEGER NOT NULL DEFAULT 0');
      // 老数据按 id 初始化顺序；新插入的用 MAX+1，不会撞上 0
      await env.DB.prepare('UPDATE monitors SET sort_order = id WHERE sort_order = 0').run();
      return true;
    })().catch((e) => {
      schemaReady = null;
      console.error('ensureSchema failed', e?.message);
      throw e;
    });
  }
  return schemaReady;
}

/* ------------------------------------------------------------------ *
 * Telegram
 * ------------------------------------------------------------------ */

async function telegramConfig(env) {
  const chatId = (await cfgGet(env, 'tg_chat_id', '')) || env.TG_CHAT_ID || '';
  const botToken = (await cfgGet(env, 'tg_bot_token', '')) || env.TG_BOT_TOKEN || '';
  const pushEnabled = (await cfgGet(env, 'tg_push_enabled', true)) !== false;
  return { chatId, botToken, pushEnabled, configured: Boolean(chatId && botToken) };
}

async function sendTelegram(env, text, { force = false } = {}) {
  const { chatId, botToken, pushEnabled, configured } = await telegramConfig(env);
  if (!configured) return { sent: false, reason: '未配置 Bot Token 或 Chat ID' };
  if (!pushEnabled && !force) return { sent: false, reason: 'disabled' };
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      console.error('telegram failed', res.status, (await res.text()).slice(0, 200));
      return { sent: false, reason: `http ${res.status}` };
    }
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: String(e?.message || e) };
  }
}

/* ------------------------------------------------------------------ *
 * 鉴权
 * ------------------------------------------------------------------ */

async function requireAuth(c, next) {
  if (!(await verifySessionToken(c.env, getCookie(c, 'aas_session')))) {
    return c.json({ error: '未授权访问' }, 401);
  }
  await next();
}

app.post('/api/login', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { username, password } = body || {};
  const now = Date.now();

  const lock = (await cfgGet(c.env, 'login_lock', null)) || { fails: 0, until: 0 };
  if (lock.until > now) {
    return c.json({ error: `尝试次数过多，请 ${Math.ceil((lock.until - now) / 1000)} 秒后再试` }, 429);
  }

  const expectedPass = c.env.ADMIN_PASSWORD || '';
  if (!expectedPass) return c.json({ error: '服务端未设置 ADMIN_PASSWORD' }, 500);

  const okUser = await safeEqual(username, c.env.ADMIN_USERNAME || 'admin');
  const okPass = await safeEqual(password, expectedPass);

  if (okUser && okPass) {
    await cfgSet(c.env, 'login_lock', { fails: 0, until: 0 });
    const token = await makeSessionToken(c.env);
    setCookie(c, 'aas_session', token, {
      httpOnly: true,
      secure: new URL(c.req.url).protocol === 'https:',
      sameSite: 'Lax',
      path: '/',
      maxAge: Math.floor(SESSION_TTL_MS / 1000),
    });
    return c.json({ success: true });
  }

  const fails = (lock.fails || 0) + 1;
  const until = fails >= MAX_LOGIN_FAILS ? now + LOGIN_LOCK_MS : 0;
  await cfgSet(c.env, 'login_lock', { fails: until ? 0 : fails, until });
  return c.json({ error: '用户名或密码错误' }, 401);
});

app.post('/api/logout', async (c) => {
  deleteCookie(c, 'aas_session', { path: '/' });
  return c.json({ success: true });
});

app.get('/api/session', async (c) => {
  const authed = await verifySessionToken(c.env, getCookie(c, 'aas_session'));
  return c.json({ authenticated: authed });
});

/* ------------------------------------------------------------------ *
 * 监控项：读取
 * ------------------------------------------------------------------ */

function rowToMonitor(row, hitKey) {
  let schedule = {};
  try {
    schedule = JSON.parse(row.schedule_json || '{}');
  } catch {
    /* ignore */
  }
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    method: row.method,
    cron: row.cron,
    cronText: describeCron(row.cron),
    timezone: row.timezone,
    schedule,
    timeout: row.timeout,
    expectStatus: row.expect_status,
    keyword: row.keyword || '',
    retryCount: row.retry_count ?? 0,
    retryInterval: row.retry_interval ?? 3,
    enabled: Boolean(row.enabled),
    alert: Boolean(row.alert),
    trigger: row.trigger_mode === 'cf' ? 'cf' : row.trigger_mode === 'external' ? 'external' : 'cronjob',
    imported: Boolean(row.imported),
    jobId: row.job_id ?? null,
    jobMissing: Boolean(row.job_missing),
    hitKey,
    last: row.last_ts
      ? {
          ts: row.last_ts,
          ok: row.last_ok === null ? null : Boolean(row.last_ok),
          status: row.last_status,
          duration: row.last_duration,
          error: row.last_error,
        }
      : null,
  };
}

/** 从 D1 row 构造 runCheckWithRetry 需要的输入 */
function checkInputFromRow(row) {
  return {
    id: row.id,
    url: row.url,
    method: row.method,
    timeout: row.timeout,
    expect_status: row.expect_status,
    keyword: row.keyword,
    retry_count: row.retry_count ?? 0,
    retry_interval: row.retry_interval ?? 3,
  };
}

app.get('/api/monitors', requireAuth, async (c) => {
  const { results } = await c.env.DB.prepare('SELECT * FROM monitors ORDER BY sort_order, id').all();
  const ids = results.map((r) => r.id);
  const stats = await loadStats(c.env.DB, ids);

  const monitors = [];
  for (const row of results) {
    const hitKey = await hitKeyFor(c.env, row.id);
    monitors.push({ ...rowToMonitor(row, hitKey), stats: stats[row.id] || null });
  }
  return c.json({ monitors, cronApi: hasCronApi(c.env), origin: new URL(c.req.url).origin });
});

app.get('/api/monitors/:id/checks', requireAuth, async (c) => {
  const id = Number(c.req.param('id'));
  const limit = Math.min(200, Math.max(1, Number(c.req.query('limit')) || 50));
  const { results } = await c.env.DB.prepare(
    'SELECT ts, ok, status, duration, error, source FROM checks WHERE monitor_id = ? ORDER BY ts DESC LIMIT ?',
  )
    .bind(id, limit)
    .all();
  return c.json({ checks: results.map((r) => ({ ...r, ok: Boolean(r.ok) })) });
});

/* ------------------------------------------------------------------ *
 * 监控项：写入
 * ------------------------------------------------------------------ */

function validateInput(body) {
  const name = String(body?.name || '').trim();
  const url = String(body?.url || '').trim();
  const cron = String(body?.cron || '').trim();
  const trigger = body?.trigger === 'cf' ? 'cf' : body?.trigger === 'external' ? 'external' : 'cronjob';

  if (!name) return { error: '名称不能为空' };
  if (name.length > 100) return { error: '名称太长（最多 100 字）' };

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { error: 'URL 格式不正确' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { error: '只支持 http/https' };

  let built;
  try {
    built = buildSchedule(cron, body?.timezone || DEFAULT_TZ);
  } catch (e) {
    if (e instanceof CronError) return { error: e.message };
    throw e;
  }

  return {
    name,
    url,
    cron: built.cron,
    timezone: body?.timezone || DEFAULT_TZ,
    scheduleJson: JSON.stringify(built.schedule),
    timeout: Math.min(60, Math.max(5, Number(body?.timeout) || 15)),
    expectStatus: String(body?.expectStatus || '2xx').trim() || '2xx',
    keyword: String(body?.keyword || '').trim() || null,
    retryCount: Math.max(0, Math.min(5, Math.floor(Number(body?.retryCount) || 0))),
    retryInterval: Math.max(1, Math.min(30, Math.floor(Number(body?.retryInterval) || 3))),
    enabled: body?.enabled === false ? 0 : 1,
    alert: body?.alert === false ? 0 : 1,
    trigger,
  };
}

/** 插一行监控项，返回新 id */
async function insertMonitorRow(env, v) {
  const now = Date.now();
  const ins = await env.DB.prepare(
    `INSERT INTO monitors (name, url, method, cron, timezone, schedule_json, timeout, expect_status, keyword,
                           retry_count, retry_interval,
                           enabled, alert, trigger_mode, job_id, last_ts, created_at, sort_order)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, NULL, 0, ?15,
             (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM monitors))`,
  )
    .bind(
      v.name,
      v.url,
      'GET',
      v.cron,
      v.timezone,
      v.scheduleJson,
      v.timeout,
      v.expectStatus,
      v.keyword,
      v.retryCount || 0,
      v.retryInterval || 3,
      v.enabled,
      v.alert,
      v.trigger || TRIGGER_CRONJOB,
      now,
    )
    .run();
  return ins.meta?.last_row_id;
}

/** 把监控项 + 站点域名交给 cron-job.org，返回 jobId */
async function pushJobToCron(env, monitor, origin) {
  const client = createClient(env);
  const payload = buildJobPayload({ ...monitor, hitKey: await hitKeyFor(env, monitor.id) }, origin);
  const res = await client.createJob(payload);
  return res.jobId;
}

app.post('/api/monitors', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const v = validateInput(body);
  if (v.error) return c.json({ error: v.error }, 400);

  const id = await insertMonitorRow(c.env, v);
  const origin = new URL(c.req.url).origin;
  const monitor = {
    id,
    name: v.name,
    url: v.url,
    enabled: v.enabled,
    timeout: v.timeout,
    retryCount: v.retryCount,
    retryInterval: v.retryInterval,
    schedule: JSON.parse(v.scheduleJson),
  };

  let warning = null;
  if (v.trigger === TRIGGER_CRONJOB) {
    try {
      const jobId = await pushJobToCron(c.env, monitor, origin);
      await c.env.DB.prepare('UPDATE monitors SET job_id = ? WHERE id = ?').bind(jobId, id).run();
      monitor.job_id = jobId;
    } catch (e) {
      warning = `监控已保存，但同步到 cron-job.org 失败：${e.message}`;
    }
  }

  return c.json({ success: true, id, trigger: v.trigger, jobId: monitor.job_id ?? null, warning });
});

app.put('/api/monitors/:id', requireAuth, async (c) => {
  const id = Number(c.req.param('id'));
  const body = await c.req.json().catch(() => ({}));
  const v = validateInput(body);
  if (v.error) return c.json({ error: v.error }, 400);

  const existing = await c.env.DB.prepare('SELECT * FROM monitors WHERE id = ?').bind(id).first();
  if (!existing) return c.json({ error: '监控项不存在' }, 404);

  await c.env.DB.prepare(
    `UPDATE monitors
        SET name = ?1, url = ?2, cron = ?3, timezone = ?4, schedule_json = ?5,
            timeout = ?6, expect_status = ?7, keyword = ?8, enabled = ?9, alert = ?10, trigger_mode = ?11,
            retry_count = ?12, retry_interval = ?13
      WHERE id = ?14`,
  )
    .bind(
      v.name,
      v.url,
      v.cron,
      v.timezone,
      v.scheduleJson,
      v.timeout,
      v.expectStatus,
      v.keyword,
      v.enabled,
      v.alert,
      v.trigger,
      v.retryCount,
      v.retryInterval,
      id,
    )
    .run();

  const origin = new URL(c.req.url).origin;
  const monitor = {
    id,
    name: v.name,
    url: v.url,
    enabled: v.enabled,
    timeout: v.timeout,
    retryCount: v.retryCount,
    retryInterval: v.retryInterval,
    schedule: JSON.parse(v.scheduleJson),
  };

  const wasMode = existing.trigger_mode || TRIGGER_CRONJOB;
  const keepImported = existing.imported ? 1 : 0;
  let warning = null;
  let jobId = existing.job_id ?? null;

  if (v.trigger === TRIGGER_CF) {
    // 切到 CF 触发：删掉 cron-job.org 上的旧任务，避免同一监控被两边各跑一遍
    if (jobId) {
      try {
        await createClient(c.env).deleteJob(jobId);
      } catch (e) {
        if (e.status !== 404) warning = `已改为 CF 触发，但删除 cron-job.org 旧任务失败：${e.message}`;
      }
    }
    jobId = null;
    await c.env.DB.prepare('UPDATE monitors SET job_id = NULL, job_missing = 0, imported = 0 WHERE id = ?').bind(id).run();
  } else if (v.trigger === TRIGGER_EXTERNAL) {
    // 直连：远端任务打目标站本身，本站不参与，也就记录不到结果
    try {
      if (jobId) {
        await createClient(c.env).updateJob(jobId, buildDirectPayload(monitor));
      } else {
        jobId = (await createClient(c.env).createJob(buildDirectPayload(monitor))).jobId;
      }
      await c.env.DB.prepare('UPDATE monitors SET job_id = ?, job_missing = 0, imported = 1 WHERE id = ?').bind(jobId, id).run();
    } catch (e) {
      warning = `已保存，但同步到 cron-job.org 失败：${e.message}`;
    }
  } else {
    try {
      if (jobId) {
        await createClient(c.env).updateJob(jobId, buildJobPayload({ ...monitor, hitKey: await hitKeyFor(c.env, id) }, origin));
        const imported = wasMode === TRIGGER_EXTERNAL ? 1 : keepImported;
        await c.env.DB.prepare('UPDATE monitors SET job_missing = 0, imported = ? WHERE id = ?').bind(imported, id).run();
      } else {
        jobId = await pushJobToCron(c.env, monitor, origin);
        await c.env.DB.prepare('UPDATE monitors SET job_id = ?, job_missing = 0 WHERE id = ?').bind(jobId, id).run();
      }
    } catch (e) {
      warning = `已保存，但同步到 cron-job.org 失败：${e.message}`;
    }
  }

  return c.json({ success: true, trigger: v.trigger, jobId: jobId ?? null, warning });
});

app.post('/api/monitors/:id/toggle', requireAuth, async (c) => {
  const id = Number(c.req.param('id'));
  const row = await c.env.DB.prepare('SELECT * FROM monitors WHERE id = ?').bind(id).first();
  if (!row) return c.json({ error: '监控项不存在' }, 404);

  const next = row.enabled ? 0 : 1;
  await c.env.DB.prepare('UPDATE monitors SET enabled = ? WHERE id = ?').bind(next, id).run();

  let warning = null;
  if (row.job_id && (row.trigger_mode || TRIGGER_CRONJOB) !== TRIGGER_CF) {
    try {
      await createClient(c.env).updateJob(row.job_id, { enabled: Boolean(next) });
    } catch (e) {
      warning = `本地已切换，但 cron-job.org 未同步：${e.message}`;
    }
  }
  return c.json({ success: true, enabled: Boolean(next), warning });
});

app.delete('/api/monitors/:id', requireAuth, async (c) => {
  const id = Number(c.req.param('id'));
  const row = await c.env.DB.prepare('SELECT * FROM monitors WHERE id = ?').bind(id).first();
  if (!row) return c.json({ error: '监控项不存在' }, 404);

  let warning = null;
  let note = null;
  // 直连（纳管）的远端任务是用户自己的，删除监控项时只解除纳管，不动远端
  if (row.job_id && (row.trigger_mode || TRIGGER_CRONJOB) === TRIGGER_EXTERNAL) {
    note = `已解除纳管，cron-job.org 上的任务 #${row.job_id} 保留未动`;
  } else if (row.job_id) {
    try {
      await createClient(c.env).deleteJob(row.job_id);
    } catch (e) {
      if (e.status !== 404) warning = `本地已删除，但 cron-job.org 上删不掉：${e.message}`;
    }
  }
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM checks WHERE monitor_id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM monitors WHERE id = ?').bind(id),
  ]);
  return c.json({ success: true, warning, note });
});

/* ---------------- 拖拽排序 ---------------- */

app.post('/api/monitors/reorder', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const ids = Array.isArray(body?.ids)
    ? body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : [];

  if (!ids.length) return c.json({ error: '缺少 ids' }, 400);
  if (new Set(ids).size !== ids.length) return c.json({ error: 'ids 有重复项' }, 400);

  const { results } = await c.env.DB.prepare('SELECT id FROM monitors').all();
  const known = new Set((results || []).map((r) => r.id));
  if (ids.length !== known.size || ids.some((id) => !known.has(id))) {
    return c.json({ error: '顺序列表和现有监控对不上，请刷新后重试' }, 409);
  }

  await c.env.DB.batch(
    ids.map((id, i) => c.env.DB.prepare('UPDATE monitors SET sort_order = ?1 WHERE id = ?2').bind(i + 1, id)),
  );
  return c.json({ success: true });
});

/* ---------------- 批量删除 ---------------- */

app.post('/api/monitors/batch-delete', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const ids = [
    ...new Set(
      Array.isArray(body?.ids) ? body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [],
    ),
  ];

  if (!ids.length) return c.json({ error: '缺少 ids' }, 400);
  if (ids.length > 100) return c.json({ error: '一次最多删除 100 个' }, 400);

  const placeholders = ids.map(() => '?').join(',');
  const { results } = await c.env.DB.prepare(`SELECT * FROM monitors WHERE id IN (${placeholders})`)
    .bind(...ids)
    .all();
  const rows = results || [];

  const warnings = [];
  const notes = [];
  for (const row of rows) {
    // 直连（纳管）的远端任务是用户自己的，只解除纳管
    if (row.job_id && (row.trigger_mode || TRIGGER_CRONJOB) === TRIGGER_EXTERNAL) {
      notes.push(`#${row.id} 已解除纳管，远端任务 #${row.job_id} 保留`);
    } else if (row.job_id) {
      try {
        await createClient(c.env).deleteJob(row.job_id);
      } catch (e) {
        if (e.status !== 404) warnings.push(`#${row.id} 本地已删，但远端删不掉：${e.message}`);
      }
    }
  }

  await c.env.DB.batch([
    c.env.DB.prepare(`DELETE FROM checks WHERE monitor_id IN (${placeholders})`).bind(...ids),
    c.env.DB.prepare(`DELETE FROM monitors WHERE id IN (${placeholders})`).bind(...ids),
  ]);

  return c.json({ success: true, deleted: rows.length, warnings, notes });
});

app.post('/api/monitors/:id/test', requireAuth, async (c) => {
  const id = Number(c.req.param('id'));
  const row = await c.env.DB.prepare('SELECT * FROM monitors WHERE id = ?').bind(id).first();
  if (!row) return c.json({ error: '监控项不存在' }, 404);

  const monitor = checkInputFromRow(row);
  const result = await runCheckWithRetry(monitor);
  await recordCheck(c.env, monitor, result, 'manual');
  return c.json({ success: true, result });
});

/* ------------------------------------------------------------------ *
 * 1.x 数据迁移（urls 表 → monitors）
 * ------------------------------------------------------------------ */

app.get('/api/migrate/legacy', requireAuth, async (c) => {
  const rows = await readLegacyUrls(c.env.DB);
  const { results } = await c.env.DB.prepare('SELECT url FROM monitors').all();
  const existing = new Set((results || []).map((r) => r.url));
  const pending = rows.filter((r) => r.url && !existing.has(r.url));

  return c.json({
    available: rows.length > 0,
    total: rows.length,
    pending: pending.length,
    already: rows.length - pending.length,
    preview: pending.slice(0, 30),
  });
});

app.post('/api/migrate/legacy', requireAuth, async (c) => {
  const rows = await readLegacyUrls(c.env.DB);
  if (!rows.length) {
    return c.json({ success: true, imported: 0, skipped: 0, jobs: 0, warning: '没有找到旧数据：urls 表不存在或为空' });
  }

  const { results } = await c.env.DB.prepare('SELECT url FROM monitors').all();
  const existing = new Set((results || []).map((r) => r.url));
  const origin = new URL(c.req.url).origin;

  const report = { imported: 0, skipped: 0, jobs: 0, jobErrors: [], errors: [] };

  for (const row of rows) {
    let parsed;
    try {
      parsed = new URL(row.url);
    } catch {
      report.skipped += 1;
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      report.skipped += 1;
      continue;
    }
    if (existing.has(row.url)) {
      report.skipped += 1;
      continue;
    }

    let built;
    try {
      built = buildSchedule(row.cron, DEFAULT_TZ);
    } catch (e) {
      report.errors.push(`${row.name}：${e.message}`);
      continue;
    }

    const v = {
      name: row.name.slice(0, 100),
      url: row.url,
      cron: built.cron,
      timezone: DEFAULT_TZ,
      scheduleJson: JSON.stringify(built.schedule),
      timeout: 15,
      expectStatus: '2xx',
      keyword: null,
      enabled: row.enabled ? 1 : 0,
      alert: 1,
    };

    const id = await insertMonitorRow(c.env, v);
    existing.add(row.url);
    report.imported += 1;

    try {
      const jobId = await pushJobToCron(
        c.env,
        { id, name: v.name, url: v.url, enabled: v.enabled, timeout: v.timeout, schedule: built.schedule },
        origin,
      );
      await c.env.DB.prepare('UPDATE monitors SET job_id = ? WHERE id = ?').bind(jobId, id).run();
      report.jobs += 1;
    } catch (e) {
      report.jobErrors.push(`${v.name}：${e.message}`);
    }
  }

  if (report.jobErrors.length) {
    report.warning = `${report.imported} 条已导入，但 ${report.jobErrors.length} 条没能创建定时任务`;
  }

  return c.json({ success: true, ...report });
});

/* ------------------------------------------------------------------ *
 * cron-job.org 同步
 * ------------------------------------------------------------------ */

app.get('/api/cron/info', requireAuth, async (c) => {
  return c.json({
    configured: hasCronApi(c.env),
    apiBase: c.env.CRON_API_BASE || 'https://api.cron-job.org',
  });
});

/** 主动拉一次远端 job 列表，核对本地 job_id 是否还在（会消耗 1 次 API 配额） */
app.post('/api/cron/sync', requireAuth, async (c) => {
  let jobs;
  try {
    jobs = (await createClient(c.env).listJobs()).jobs || [];
  } catch (e) {
    return c.json({ error: e.message }, e.status === 401 || e.status === 403 ? 400 : 502);
  }

  const remote = new Map(jobs.map((j) => [j.jobId, j]));
  const { results } = await c.env.DB.prepare(
    'SELECT id, name, url, cron, enabled, job_id, trigger_mode FROM monitors',
  ).all();

  const report = {
    total: results.length,
    remoteJobs: jobs.length,
    ok: 0,
    cf: 0,
    missing: [],
    disabled: [],
    orphan: [],
    external: [],
  };
  const localJobIds = new Set();

  for (const row of results) {
    if (row.trigger_mode === 'cf') {
      report.cf += 1;
      continue;
    }
    if (row.job_id && remote.has(row.job_id)) {
      localJobIds.add(row.job_id);
      const j = remote.get(row.job_id);
      if (j.enabled && !row.enabled) {
        report.disabled.push({ id: row.id, name: row.name, reason: '本地暂停，远端仍在运行' });
      } else if (!j.enabled && row.enabled) {
        report.disabled.push({ id: row.id, name: row.name, reason: '远端已暂停，本地是启用' });
      } else {
        report.ok += 1;
      }
    } else if (row.job_id) {
      report.missing.push({ id: row.id, name: row.name, jobId: row.job_id });
    }
  }

  for (const j of jobs) {
    if (localJobIds.has(j.jobId)) continue;
    const m = /\/api\/hit\?[^#]*\bid=(\d+)/.exec(j.url || '');
    if (m) {
      report.orphan.push({ jobId: j.jobId, title: j.title, url: j.url, monitorId: Number(m[1]) });
    } else {
      report.external.push({
        jobId: j.jobId,
        title: j.title,
        url: j.url,
        enabled: Boolean(j.enabled),
        cron: stringifyCron(j.schedule),
        cronText: describeCron(stringifyCron(j.schedule)),
      });
    }
  }

  // 顺手把本地 job_missing 标记刷新（哪边删了，下次打开管理页就能看到）
  const stmts = [
    ...report.missing.map((m) => c.env.DB.prepare('UPDATE monitors SET job_missing = 1 WHERE id = ?').bind(m.id)),
    ...results
      .filter((row) => row.trigger_mode !== 'cf' && row.job_id && remote.has(row.job_id))
      .map((row) => c.env.DB.prepare('UPDATE monitors SET job_missing = 0 WHERE id = ?').bind(row.id)),
  ];
  for (let i = 0; i < stmts.length; i += 50) await c.env.DB.batch(stmts.slice(i, i + 50));

  return c.json({ success: true, report });
});

/** 把已被接管的任务改回直连：远端 URL 还原成目标站，不再经过本站 */
app.post('/api/monitors/:id/direct', requireAuth, async (c) => {
  const id = Number(c.req.param('id'));
  const row = await c.env.DB.prepare('SELECT * FROM monitors WHERE id = ?').bind(id).first();
  if (!row) return c.json({ error: '监控项不存在' }, 404);
  if ((row.trigger_mode || TRIGGER_CRONJOB) === TRIGGER_EXTERNAL) {
    return c.json({ error: '这个监控已经是直连模式了' }, 400);
  }

  const monitor = {
    id,
    name: row.name,
    url: row.url,
    enabled: Boolean(row.enabled),
    timeout: row.timeout,
    retryCount: row.retry_count ?? 0,
    retryInterval: row.retry_interval ?? 3,
    schedule: JSON.parse(row.schedule_json || '{}'),
  };

  let jobId = row.job_id ?? null;
  try {
    const client = createClient(c.env);
    if (jobId) {
      await client.updateJob(jobId, buildDirectPayload(monitor));
    } else {
      jobId = (await client.createJob(buildDirectPayload(monitor))).jobId;
    }
  } catch (e) {
    return c.json({ error: `改回直连失败：${e.message}` }, 502);
  }

  await c.env.DB.prepare(
    'UPDATE monitors SET trigger_mode = ?, job_id = ?, job_missing = 0, imported = 1 WHERE id = ?',
  )
    .bind(TRIGGER_EXTERNAL, jobId, id)
    .run();

  return c.json({ success: true, jobId });
});

/** 把 cron-job.org 上已有的（非本站建的）任务纳管成本站监控 */
app.post('/api/cron/import', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const jobId = Number(body?.jobId);
  if (!jobId) return c.json({ error: '缺少 jobId' }, 400);

  let job;
  try {
    job = ((await createClient(c.env).listJobs()).jobs || []).find((j) => j.jobId === jobId);
  } catch (e) {
    return c.json({ error: e.message }, 502);
  }
  if (!job) return c.json({ error: '远端任务不存在' }, 404);

  const dup = await c.env.DB.prepare('SELECT id FROM monitors WHERE job_id = ?').bind(jobId).first();
  if (dup) return c.json({ error: '这个任务已经导入过了' }, 409);
  // 已经是本站回调地址的任务不能再当监控项导入，否则会自己检查自己
  if (/\/api\/hit\b/.test(String(job.url || ''))) {
    return c.json({ error: '这个任务的地址已经是本站的 /api/hit 回调，不需要导入' }, 400);
  }

  // takeover=true：把远端任务改写成经本站检查（能统计，但会改掉原来的 URL）
  // 默认 false：只纳管，远端任务原样不动（本站记录不到检查结果）
  const takeover = body?.takeover === true;

  const cron = stringifyCron(job.schedule);
  const timezone = job.schedule?.timezone || DEFAULT_TZ;
  const name = String(job.title || '').replace(/^\[uptime\]\s*/i, '').trim() || `外部任务 ${jobId}`;
  const v = validateInput({ name, url: job.url, cron, timezone, enabled: job.enabled !== false });
  if (v.error) return c.json({ error: `无法导入：${v.error}` }, 400);

  const id = await insertMonitorRow(c.env, { ...v, trigger: takeover ? TRIGGER_CRONJOB : TRIGGER_EXTERNAL });
  await c.env.DB.prepare('UPDATE monitors SET job_id = ?, job_missing = 0, imported = 1 WHERE id = ?').bind(jobId, id).run();

  let warning = null;
  if (takeover) {
    // 只有显式接管时才改写远端 URL，否则用户原来的任务会被我们悄悄改掉
    try {
      await createClient(c.env).updateJob(
        jobId,
        buildJobPayload(
          {
            id,
            name: v.name,
            url: v.url,
            enabled: v.enabled,
            timeout: v.timeout,
            retryCount: v.retryCount,
            retryInterval: v.retryInterval,
            schedule: JSON.parse(v.scheduleJson),
            // 少了这个回调地址会是 /api/hit?id=..&k=undefined，验签必失败
            hitKey: await hitKeyFor(c.env, id),
          },
          new URL(c.req.url).origin,
        ),
      );
    } catch (e) {
      warning = `已导入，但把远端任务改为经本站检查失败：${e.message}`;
    }
  }

  return c.json({ success: true, id, takeover, warning });
});

/** 远端 job 被删后重建（保留原有本地历史记录） */
app.post('/api/monitors/:id/rebuild', requireAuth, async (c) => {
  const id = Number(c.req.param('id'));
  const row = await c.env.DB.prepare('SELECT * FROM monitors WHERE id = ?').bind(id).first();
  if (!row) return c.json({ error: '监控项不存在' }, 404);
  if (row.trigger_mode === TRIGGER_CF) return c.json({ error: 'CF 触发的任务不需要重建远端 job' }, 400);

  const monitor = {
    id,
    name: row.name,
    url: row.url,
    enabled: Boolean(row.enabled),
    timeout: row.timeout,
    retryCount: row.retry_count ?? 0,
    retryInterval: row.retry_interval ?? 3,
    schedule: JSON.parse(row.schedule_json || '{}'),
  };

  let jobId;
  try {
    // 直连模式的监控重建后仍然直连，不能被悄悄改成 /api/hit
    jobId =
      row.trigger_mode === TRIGGER_EXTERNAL
        ? (await createClient(c.env).createJob(buildDirectPayload(monitor))).jobId
        : await pushJobToCron(c.env, monitor, new URL(c.req.url).origin);
  } catch (e) {
    return c.json({ error: `重建失败：${e.message}` }, 502);
  }
  await c.env.DB.prepare('UPDATE monitors SET job_id = ?, job_missing = 0 WHERE id = ?').bind(jobId, id).run();
  return c.json({ success: true, jobId });
});

/** 删除远端孤儿任务（本站已无对应监控项） */
app.delete('/api/cron/jobs/:jobId', requireAuth, async (c) => {
  const jobId = Number(c.req.param('jobId'));
  if (!jobId) return c.json({ error: '缺少 jobId' }, 400);
  try {
    await createClient(c.env).deleteJob(jobId);
  } catch (e) {
    if (e.status !== 404) return c.json({ error: e.message }, 502);
  }
  return c.json({ success: true });
});

/* ------------------------------------------------------------------ *
 * 站点设置
 * ------------------------------------------------------------------ */

async function settingsPayload(env) {
  const tg = await telegramConfig(env);
  const tokenFromDb = Boolean(await cfgGet(env, 'tg_bot_token', ''));
  const token = tg.botToken || '';
  return {
    showUrl: (await cfgGet(env, 'status_show_url', '1')) === '1',
    cronApi: hasCronApi(env),
    telegram: {
      chatId: tg.chatId,
      configured: tg.configured,
      pushEnabled: tg.pushEnabled,
      tokenSet: Boolean(token),
      // 只回掩码，明文 token 不出服务端
      tokenHint: token ? `${token.slice(0, 4)}…${token.slice(-4)}` : '',
      tokenFromEnv: !tokenFromDb && Boolean(env.TG_BOT_TOKEN),
    },
  };
}

app.get('/api/settings', requireAuth, async (c) => c.json(await settingsPayload(c.env)));

app.post('/api/settings', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));

  if (typeof body?.showUrl === 'boolean') {
    await cfgSet(c.env, 'status_show_url', body.showUrl ? '1' : '0');
  }
  if (typeof body?.tgChatId === 'string') {
    const v = body.tgChatId.trim();
    if (v) await cfgSet(c.env, 'tg_chat_id', v);
    else await c.env.DB.prepare('DELETE FROM config WHERE key = ?').bind('tg_chat_id').run();
  }
  if (typeof body?.tgBotToken === 'string' && body.tgBotToken.trim()) {
    await cfgSet(c.env, 'tg_bot_token', body.tgBotToken.trim());
  }
  if (body?.clearToken === true) {
    await c.env.DB.prepare('DELETE FROM config WHERE key = ?').bind('tg_bot_token').run();
  }
  if (typeof body?.tgPushEnabled === 'boolean') {
    await cfgSet(c.env, 'tg_push_enabled', body.tgPushEnabled ? 'true' : 'false');
  }

  return c.json({ success: true, ...(await settingsPayload(c.env)) });
});

app.post('/api/settings/test-telegram', requireAuth, async (c) => {
  const tg = await telegramConfig(c.env);
  if (!tg.configured) return c.json({ error: '还没填 Bot Token 或 Chat ID' }, 400);

  const r = await sendTelegram(
    c.env,
    '🔔 <b>站点监控</b> 测试消息\n\n收到这条说明 Telegram 通知已经配好了。',
    { force: true },
  );
  if (!r.sent) return c.json({ error: `发送失败：${r.reason}` }, 502);
  return c.json({ success: true });
});

/** 记录一次检查 + 状态变化告警（cron-job.org / CF / 手动 共用） */
async function handleResult(env, row, result, source) {
  await recordCheck(env, row, result, source);

  try {
    const wasOk = row.last_ok === null || row.last_ok === undefined ? null : Boolean(row.last_ok);
    const now = Date.now();
    if (!result.ok && row.alert) {
      if (now - (row.last_alert || 0) >= ALERT_COOLDOWN_MS) {
        await env.DB.prepare('UPDATE monitors SET last_alert = ? WHERE id = ?').bind(now, row.id).run();
        await sendTelegram(
          env,
          `🔴 <b>监控异常</b>\n\n📌 <b>${escapeHtml(row.name)}</b>\n🌐 ${escapeHtml(row.url)}\n` +
            `❌ ${result.status ? `HTTP ${result.status}` : '无响应'}${result.error ? ` · ${escapeHtml(result.error)}` : ''}\n` +
            `⏱ ${result.duration} ms\n🕐 ${hkString(result.checkedAt)}`,
        );
      }
    } else if (result.ok && wasOk === false) {
      await sendTelegram(
        env,
        `🟢 <b>已恢复</b>\n\n📌 <b>${escapeHtml(row.name)}</b>\n🌐 ${escapeHtml(row.url)}\n` +
          `✅ HTTP ${result.status} · ${result.duration} ms\n🕐 ${hkString(result.checkedAt)}`,
      );
    }
  } catch (e) {
    console.error('alert failed', e?.message);
  }
}

/** CF 触发：每分钟 tick 一次，把 cron 命中当前分钟的监控并发跑掉 */
async function runCfChecks(env, at = new Date()) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM monitors WHERE trigger_mode = 'cf' AND enabled = 1 ORDER BY id",
  ).all();
  const due = (results || [])
    .filter((row) => cronMatches(row.cron, at, row.timezone || DEFAULT_TZ))
    .slice(0, CF_MAX_PER_TICK);
  if (!due.length) return 0;

  // 免费版 Workers 同时打开的连接数有限，分批跑，别一次开几十个连接
  const BATCH = 5;
  for (let i = 0; i < due.length; i += BATCH) {
    await Promise.all(
      due.slice(i, i + BATCH).map(async (row) => {
        try {
          const result = await runCheckWithRetry(checkInputFromRow(row));
          await handleResult(env, row, result, 'cloudflare');
        } catch (e) {
          console.error('cf check failed', row.id, e?.message);
        }
      }),
    );
  }
  return due.length;
}

/** 自动同步：把远端已消失的 job 标记出来（不自动删本地，避免误删） */
async function markMissingJobs(env) {
  if (!hasCronApi(env)) return { skipped: 'no-api-key' };
  const jobs = (await createClient(env).listJobs()).jobs || [];
  const ids = new Set(jobs.map((j) => j.jobId));
  const { results } = await env.DB.prepare(
    "SELECT id, job_id FROM monitors WHERE trigger_mode = 'cronjob' AND job_id IS NOT NULL",
  ).all();

  const gone = results.filter((r) => !ids.has(r.job_id));
  const alive = results.filter((r) => ids.has(r.job_id));
  const stmts = [
    ...gone.map((r) => env.DB.prepare('UPDATE monitors SET job_missing = 1 WHERE id = ?').bind(r.id)),
    ...alive.map((r) => env.DB.prepare('UPDATE monitors SET job_missing = 0 WHERE id = ?').bind(r.id)),
  ];
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  return { missing: gone.length, ok: alive.length };
}

/* ------------------------------------------------------------------ *
 * 检查入口（cron-job.org 调用）
 * ------------------------------------------------------------------ */

app.get('/api/hit', async (c) => {
  const id = Number(c.req.query('id'));
  const key = c.req.query('k') || '';
  if (!Number.isFinite(id) || id <= 0) return c.json({ ok: false, error: 'bad id' }, 400);

  const expected = await hitKeyFor(c.env, id);
  if (!(await safeEqual(key, expected))) return c.json({ ok: false, error: 'forbidden' }, 403);

  const row = await c.env.DB.prepare('SELECT * FROM monitors WHERE id = ?').bind(id).first();
  if (!row) return c.json({ ok: false, error: 'not found' }, 404);
  if (!row.enabled) return c.json({ ok: true, skipped: 'disabled' });

  const monitor = checkInputFromRow(row);
  const result = await runCheckWithRetry(monitor);
  await handleResult(c.env, row, result, 'cron-job.org');

  // 永远返回 200：cron-job.org 连续失败会自动停用 job，告警交给本站
  return c.json({ ok: result.ok, status: result.status, duration: result.duration, attempts: result.attempts });
});

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
}

/* ------------------------------------------------------------------ *
 * 状态页数据（公开，不含敏感字段）
 * ------------------------------------------------------------------ */

app.get('/api/status', async (c) => {
  const showUrl = (await cfgGet(c.env, 'status_show_url', '1')) === '1';
  const { results } = await c.env.DB.prepare(
    // 外部托管的任务由 cron-job.org 直接检查目标站，本站没有数据，不上公开状态页
    `SELECT id, name, url, cron, enabled, last_ts, last_ok, last_status, last_duration, last_error
       FROM monitors WHERE trigger_mode <> 'external' ORDER BY sort_order, id`,
  ).all();
  const stats = await loadStats(
    c.env.DB,
    results.map((r) => r.id),
  );

  const monitors = results.map((r) => {
    const s = stats[r.id] || {};
    return {
      id: r.id,
      name: r.name,
      url: showUrl ? r.url : null,
      cronText: describeCron(r.cron),
      enabled: Boolean(r.enabled),
      last: r.last_ts
        ? {
            ts: r.last_ts,
            ok: r.last_ok === null ? null : Boolean(r.last_ok),
            status: r.last_status,
            duration: r.last_duration,
            error: r.last_error,
          }
        : null,
      uptime: s.uptime || { h24: null, d7: null, d30: null },
      avgMs: s.avgMs || { h24: null, d7: null, d30: null },
      total: s.total || { h24: 0, d7: 0, d30: 0 },
      heartbeat: s.heartbeat || [],
    };
  });

  const up = monitors.filter((m) => m.enabled && m.last?.ok === true).length;
  const down = monitors.filter((m) => m.enabled && m.last && m.last.ok === false).length;
  const paused = monitors.filter((m) => !m.enabled).length;

  return c.json({
    monitors,
    summary: { up, down, paused, total: monitors.length },
    showUrl,
    now: Date.now(),
  });
});

app.get('/api/health', (c) => c.json({ ok: true, at: hkString() }));

/* ------------------------------------------------------------------ *
 * 静态资源
 * ------------------------------------------------------------------ */

function serveIndex(c) {
  const url = new URL(c.req.url);
  url.pathname = '/index.html';
  return c.env.ASSETS.fetch(new Request(url.toString(), { headers: c.req.raw.headers }));
}

// 路径路由：状态页 / 登录页 / 管理页都交给前端 SPA 处理
app.get('/', serveIndex);
app.get('/status', serveIndex);
app.get('/login', serveIndex);
app.get('/admin', serveIndex);

app.get('*', (c) => {
  if (c.env.ASSETS) return c.env.ASSETS.fetch(c.req.raw);
  return c.text('Not Found', 404);
});

app.notFound((c) => c.json({ error: 'Not Found' }, 404));

app.onError((err, c) => {
  console.error('unhandled error:', err?.stack || err?.message || err);
  return c.json({ error: 'Internal Server Error' }, 500);
});

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

export default {
  async fetch(request, env, ctx) {
    await ensureSchema(env).catch(() => {});
    return app.fetch(request, env, ctx);
  },

  async scheduled(controller, env, ctx) {
    await ensureSchema(env).catch(() => {});
    const at = new Date(controller.scheduledTime || Date.now());

    // 每分钟：跑所有命中当前分钟的 CF 触发任务
    ctx.waitUntil(runCfChecks(env, at).catch((e) => console.error('cf checks failed', e?.message)));

    // 每天 03:00：自动核对 cron-job.org 上的任务是否还在
    if (cronMatches(SYNC_CRON, at, DEFAULT_TZ)) {
      ctx.waitUntil(markMissingJobs(env).catch((e) => console.error('auto sync failed', e?.message)));
    }

    // 每天 04:00：清理 90 天前的检查记录
    if (cronMatches(CLEANUP_CRON, at, DEFAULT_TZ)) {
      ctx.waitUntil(cleanupChecks(env.DB).catch((e) => console.error('cleanup failed', e?.message)));
    }
  },
};

export const __testing = { describeCron, stringifyCron, buildSchedule, cronMatches, hkString };
