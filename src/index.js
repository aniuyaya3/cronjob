/**
 * Auto-access / Uptime 监控 —— Cloudflare Workers 版
 *
 * 调度：cron-job.org REST API（每任务独立 cron，时间自定义）
 * 检查：cron-job.org 定时请求本站 /api/hit，Worker 去抓目标站并记录
 * 展示：uptime-kuma 风格状态页（心跳条 / uptime% / 响应时间）
 */

import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';

import { buildSchedule, stringifyCron, describeCron, CronError } from './schedule.js';
import { createClient, buildJobPayload, hasCronApi, CronApiError } from './cronapi.js';
import { runCheck, recordCheck } from './check.js';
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
    enabled       INTEGER NOT NULL DEFAULT 1,
    alert         INTEGER NOT NULL DEFAULT 1,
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

async function ensureSchema(env) {
  if (!env.DB) return;
  if (!schemaReady) {
    schemaReady = env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql)))
      .then(() => true)
      .catch((e) => {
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

async function sendTelegram(env, text) {
  const { chatId, botToken, pushEnabled, configured } = await telegramConfig(env);
  if (!configured || !pushEnabled) return { sent: false, reason: 'disabled' };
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
    enabled: Boolean(row.enabled),
    alert: Boolean(row.alert),
    jobId: row.job_id ?? null,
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

app.get('/api/monitors', requireAuth, async (c) => {
  const { results } = await c.env.DB.prepare('SELECT * FROM monitors ORDER BY id').all();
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
    enabled: body?.enabled === false ? 0 : 1,
    alert: body?.alert === false ? 0 : 1,
  };
}

/** 插一行监控项，返回新 id */
async function insertMonitorRow(env, v) {
  const now = Date.now();
  const ins = await env.DB.prepare(
    `INSERT INTO monitors (name, url, method, cron, timezone, schedule_json, timeout, expect_status, keyword,
                           enabled, alert, job_id, last_ts, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, NULL, 0, ?12)`,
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
      v.enabled,
      v.alert,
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
    schedule: JSON.parse(v.scheduleJson),
  };

  let warning = null;
  try {
    const jobId = await pushJobToCron(c.env, monitor, origin);
    await c.env.DB.prepare('UPDATE monitors SET job_id = ? WHERE id = ?').bind(jobId, id).run();
    monitor.job_id = jobId;
  } catch (e) {
    warning = `监控已保存，但同步到 cron-job.org 失败：${e.message}`;
  }

  return c.json({ success: true, id, jobId: monitor.job_id ?? null, warning });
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
            timeout = ?6, expect_status = ?7, keyword = ?8, enabled = ?9, alert = ?10
      WHERE id = ?11`,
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
    schedule: JSON.parse(v.scheduleJson),
  };

  let warning = null;
  let jobId = existing.job_id;
  try {
    if (jobId) {
      await createClient(c.env).updateJob(jobId, buildJobPayload({ ...monitor, hitKey: await hitKeyFor(c.env, id) }, origin));
    } else {
      jobId = await pushJobToCron(c.env, monitor, origin);
      await c.env.DB.prepare('UPDATE monitors SET job_id = ? WHERE id = ?').bind(jobId, id).run();
    }
  } catch (e) {
    warning = `已保存，但同步到 cron-job.org 失败：${e.message}`;
  }

  return c.json({ success: true, jobId: jobId ?? null, warning });
});

app.post('/api/monitors/:id/toggle', requireAuth, async (c) => {
  const id = Number(c.req.param('id'));
  const row = await c.env.DB.prepare('SELECT * FROM monitors WHERE id = ?').bind(id).first();
  if (!row) return c.json({ error: '监控项不存在' }, 404);

  const next = row.enabled ? 0 : 1;
  await c.env.DB.prepare('UPDATE monitors SET enabled = ? WHERE id = ?').bind(next, id).run();

  let warning = null;
  if (row.job_id) {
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
  if (row.job_id) {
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
  return c.json({ success: true, warning });
});

app.post('/api/monitors/:id/test', requireAuth, async (c) => {
  const id = Number(c.req.param('id'));
  const row = await c.env.DB.prepare('SELECT * FROM monitors WHERE id = ?').bind(id).first();
  if (!row) return c.json({ error: '监控项不存在' }, 404);

  const monitor = {
    id,
    url: row.url,
    method: row.method,
    timeout: row.timeout,
    expect_status: row.expect_status,
    keyword: row.keyword,
  };
  const result = await runCheck(monitor);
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
  const { results } = await c.env.DB.prepare('SELECT id, name, job_id, enabled FROM monitors').all();

  const report = { total: results.length, remoteJobs: jobs.length, ok: 0, missing: [], disabled: [], orphan: [] };
  const localIds = new Set();

  for (const row of results) {
    if (row.job_id && remote.has(row.job_id)) {
      localIds.add(row.job_id);
      const j = remote.get(row.job_id);
      if (j.enabled && !row.enabled) report.disabled.push({ id: row.id, name: row.name, reason: '本地暂停，远端还在跑' });
      if (!j.enabled && row.enabled) report.disabled.push({ id: row.id, name: row.name, reason: '远端暂停，本地是启用' });
      if (j.enabled === Boolean(row.enabled)) report.ok += 1;
    } else if (row.job_id) {
      report.missing.push({ id: row.id, name: row.name, jobId: row.job_id });
    }
  }

  for (const j of jobs) {
    if (!localIds.has(j.jobId)) report.orphan.push({ jobId: j.jobId, title: j.title, url: j.url, enabled: j.enabled });
  }

  return c.json({ success: true, report });
});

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

  const monitor = {
    id,
    url: row.url,
    method: row.method,
    timeout: row.timeout,
    expect_status: row.expect_status,
    keyword: row.keyword,
  };

  const result = await runCheck(monitor);
  await recordCheck(c.env, monitor, result, 'cron-job.org');

  // 状态变化告警：失败按冷却时间推，恢复立刻推
  try {
    const wasOk = row.last_ok === null ? null : Boolean(row.last_ok);
    const now = Date.now();
    if (!result.ok && row.alert) {
      if (now - (row.last_alert || 0) >= ALERT_COOLDOWN_MS) {
        await c.env.DB.prepare('UPDATE monitors SET last_alert = ? WHERE id = ?').bind(now, id).run();
        await sendTelegram(
          c.env,
          `🔴 <b>监控异常</b>\n\n📌 <b>${escapeHtml(row.name)}</b>\n🌐 ${escapeHtml(row.url)}\n` +
            `❌ ${result.status ? `HTTP ${result.status}` : '无响应'}${result.error ? ` · ${escapeHtml(result.error)}` : ''}\n` +
            `⏱ ${result.duration} ms\n🕐 ${hkString(result.checkedAt)}`,
        );
      }
    } else if (result.ok && wasOk === false) {
      await sendTelegram(
        c.env,
        `🟢 <b>已恢复</b>\n\n📌 <b>${escapeHtml(row.name)}</b>\n🌐 ${escapeHtml(row.url)}\n` +
          `✅ HTTP ${result.status} · ${result.duration} ms\n🕐 ${hkString(result.checkedAt)}`,
      );
    }
  } catch (e) {
    console.error('alert failed', e?.message);
  }

  // 永远返回 200：cron-job.org 连续失败会自动停用 job，告警交给本站
  return c.json({ ok: result.ok, status: result.status, duration: result.duration });
});

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
}

/* ------------------------------------------------------------------ *
 * 状态页数据（公开，不含敏感字段）
 * ------------------------------------------------------------------ */

app.get('/api/status', async (c) => {
  const { results } = await c.env.DB.prepare(
    'SELECT id, name, url, enabled, last_ts, last_ok, last_status, last_duration, last_error FROM monitors ORDER BY id',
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
      url: r.url,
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

  return c.json({ monitors, summary: { up, down, paused, total: monitors.length }, now: Date.now() });
});

app.get('/api/health', (c) => c.json({ ok: true, at: hkString() }));

/* ------------------------------------------------------------------ *
 * 静态资源
 * ------------------------------------------------------------------ */

app.get('/status', (c) => {
  const url = new URL(c.req.url);
  url.pathname = '/index.html';
  return c.env.ASSETS.fetch(new Request(url.toString(), { headers: c.req.raw.headers }));
});

app.get('*', (c) => {
  if (c.env.ASSETS) return c.env.ASSETS.fetch(c.req.raw);
  return c.text('Not Found', 404);
});

app.notFound((c) => c.json({ error: 'Not Found' }, 404));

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
    ctx.waitUntil(cleanupChecks(env.DB).catch((e) => console.error('cleanup failed', e?.message)));
  },
};

export const __testing = { describeCron, stringifyCron, buildSchedule, hkString };
