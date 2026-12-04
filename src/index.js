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
import { loadStats, cleanupChecks, cleanupThrottle } from './stats.js';
import { readLegacyUrls } from './legacy.js';

const app = new Hono();

// 安全响应头：全站统一加，静态资源和 API 都覆盖
app.use('*', async (c, next) => {
  await next();
  // 静态资源来自 ASSETS.fetch，它的响应头是 immutable 的，直接改会抛错 → 克隆一份再写
  const headers = new Headers(c.res.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', 'geolocation=(), microphone=(), camera=(), payment=()');
  headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  headers.set(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' https://challenges.cloudflare.com",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "connect-src 'self' https://challenges.cloudflare.com",
      'frame-src https://challenges.cloudflare.com',
      "base-uri 'none'",
      "form-action 'self'",
      "object-src 'none'",
    ].join('; '),
  );
  c.res = new Response(c.res.body, { status: c.res.status, statusText: c.res.statusText, headers });
});

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
// 登录防护：单 IP 硬限（只锁这个 IP，锁不住管理员）
const IP_FAIL_LIMIT = 5;
const IP_LOCK_MS = 5 * 60 * 1000;
// 登录防护：全局层只做递增延迟，不做硬锁，避免任何人输错几次就把管理员挡在门外
const GLOBAL_FAIL_SOFT_LIMIT = 10;
const GLOBAL_WINDOW_MS = 10 * 60 * 1000;
const GLOBAL_MAX_DELAY_MS = 5000;
// 告警：状态跃迁时推一次，失败就留在 alert_pending，由每分钟的 cron tick 补发。
// 不在请求里 sleep 重试——那会把 /api/hit 拖慢 5 秒，cron-job.org 可能先超时。

// 单次检查（含重试）的总耗时上限：cron-job.org 回调最多等 60 秒，留点余量
const CHECK_BUDGET_SEC = 50;

// 单个请求里最多对 cron-job.org 发多少个写操作：免费版单请求 50 个子请求上限
const MAX_REMOTE_OPS = 30;
// 导入配置：一次最多几条，以及一次最多建几个远端任务（PUT /jobs 限 5 次/分钟）
const IMPORT_MAX_MONITORS = 50;
const IMPORT_JOB_LIMIT = 5;
const DEFAULT_TZ = 'Asia/Shanghai';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 触发方式：cronjob = cron-job.org 外部调度；cf = Worker 内部 Cron Trigger
const TRIGGER_CRONJOB = 'cronjob';
const TRIGGER_CF = 'cf';
// 外部托管：远端 job 直接打目标站，本站只纳管不改写（也记录不到结果）
const TRIGGER_EXTERNAL = 'external';
// 单次 tick 最多并发检查多少个 CF 任务，避免撑爆一次 scheduled 调用
const CF_MAX_PER_TICK = 20;
// 顺延队列上限：持续超载时宁可报错也不要无限堆积
const CF_PENDING_MAX = 200;
// 顺延超过这个时间的任务直接丢弃（Worker 停摆很久后没必要再补跑陈旧检查）
const CF_PENDING_TTL_MS = 60 * 60 * 1000;
// 清理 + 自动同步（每天各一次，走同一条每分钟的 tick）
const CLEANUP_CRON = '0 4 * * *';
const SYNC_CRON = '0 3 * * *';

const encoder = new TextEncoder();

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

/** 宽容解析布尔：兼容早期写进 config 的字符串 'true'/'false' */
function asBool(v, def = false) {
  if (v === true || v === 1) return true;
  if (v === false || v === 0) return false;
  if (typeof v === 'string') {
    const t = v.trim().toLowerCase();
    if (t === 'true' || t === '1') return true;
    if (t === 'false' || t === '0' || t === '') return false;
  }
  return def;
}

async function sha256Hex(input) {
  const buf = await crypto.subtle.digest('SHA-256', encoder.encode(String(input)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 取真实来源 IP（CF 会带 cf-connecting-ip；本地 dev 退回 x-forwarded-for） */
function clientIp(c) {
  return (
    c.req.header('cf-connecting-ip') ||
    (c.req.header('x-forwarded-for') || '').split(',')[0].trim() ||
    'unknown'
  );
}

/** 站点默认时区下的可读时间；不再硬编码 UTC+8 */
function hkString(ts = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: DEFAULT_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ts));
  const g = (type) => parts.find((p) => p.type === type)?.value || '00';
  return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}:${g('second')}`;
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

const NO_SECRET_MSG = '服务端未配置 SESSION_SECRET（至少 16 位），请运行 wrangler secret put SESSION_SECRET';

/**
 * 只认环境变量里的密钥，绝不回落到仓库里的默认值。
 * 没有密钥时返回 null，调用方必须显式拒绝，而不是拿弱密钥继续签发/验证令牌。
 */
function validSecret(v) {
  return v && String(v).length >= 16 ? String(v) : null;
}

function sessionSecret(env) {
  return validSecret(env.SESSION_SECRET);
}

/** 预置的下一代密钥：设了它，新建/重建的远端 job 就已经用新 key 了 */
function nextSecret(env) {
  return validSecret(env.SESSION_SECRET_NEXT);
}

async function hitKeyWith(secret, id) {
  const full = await hmacSign(secret, `hit.${id}`);
  return full.slice(0, 24);
}

/**
 * 每个监控项一个不可猜测的 hit key，不需要存库。
 *
 * 轮换 SESSION_SECRET 会让所有远端 job 里存的 k 失效。CF 的 secret 是只写不可读的，
 * 谁也不知道线上那串旧值，所以不能靠「把旧值留着当 PREV」来过渡。做法反过来：
 * 先把「下一代」密钥预置成 SESSION_SECRET_NEXT，让新建/重建的 job 直接用新 key，
 * 全部换完再把 SESSION_SECRET 换成同一个值、删掉 NEXT —— 全程不需要知道旧值。
 */
async function hitKeyFor(env, id) {
  const secret = nextSecret(env) || sessionSecret(env);
  if (!secret) throw new Error(NO_SECRET_MSG);
  return hitKeyWith(secret, id);
}

/** 验签：当前密钥 + 预置的下一代，重建过渡期内都算通过 */
async function hitKeyMatches(env, id, key) {
  if (!key) return false;
  const secrets = [env.SESSION_SECRET, env.SESSION_SECRET_NEXT].map(validSecret).filter(Boolean);
  for (const secret of secrets) {
    if (await safeEqual(key, await hitKeyWith(secret, id))) return true;
  }
  return false;
}

async function makeSessionToken(env) {
  const secret = sessionSecret(env);
  if (!secret) throw new Error(NO_SECRET_MSG);
  const exp = Date.now() + SESSION_TTL_MS;
  const sig = await hmacSign(secret, `session.${exp}`);
  return `${exp}.${sig}`;
}

async function verifySessionToken(env, raw) {
  const secret = sessionSecret(env);
  if (!secret) return false;
  if (!raw || typeof raw !== 'string') return false;
  const idx = raw.lastIndexOf('.');
  if (idx <= 0) return false;
  const exp = Number(raw.slice(0, idx));
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const expect = await hmacSign(secret, `session.${exp}`);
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
    state         TEXT,
    alert_pending TEXT,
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
  // 登录限流：按 key 原子累加（'global' 或 'ip:<hash>'），避免读-改-写竞态
  `CREATE TABLE IF NOT EXISTS login_throttle (
    key      TEXT PRIMARY KEY,
    fails    INTEGER NOT NULL DEFAULT 0,
    first_ts INTEGER NOT NULL DEFAULT 0,
    last_ts  INTEGER NOT NULL DEFAULT 0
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
      // 告警状态机：state 记当前状态，alert_pending 记还没发出去的告警（fail / recover）
      await ensureColumn(env, 'monitors', 'state', 'state TEXT');
      await ensureColumn(env, 'monitors', 'alert_pending', 'alert_pending TEXT');
      // 老数据按 id 初始化顺序；新插入的用 MAX+1，不会撞上 0。
      // 只跑一次：全表写不该在每次 isolate 冷启动时重复，白烧 D1 写入额度。
      const done = await env.DB.prepare("SELECT value FROM config WHERE key = 'sort_init'").first();
      if (!done) {
        await env.DB.batch([
          env.DB.prepare('UPDATE monitors SET sort_order = id WHERE sort_order = 0'),
          env.DB.prepare("INSERT INTO config (key, value) VALUES ('sort_init', '1') ON CONFLICT(key) DO NOTHING"),
        ]);
      }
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
  const pushEnabled = asBool(await cfgGet(env, 'tg_push_enabled', true), true);
  return { chatId, botToken, pushEnabled, configured: Boolean(chatId && botToken) };
}

async function sendTelegram(env, text, { force = false } = {}) {
  const { chatId, botToken, pushEnabled, configured } = await telegramConfig(env);
  if (!configured) return { sent: false, reason: '未配置 Bot Token 或 Chat ID' };
  if (!pushEnabled && !force) return { sent: false, reason: 'disabled' };
  try {
    // 域名可配置：本地 e2e 用假 Telegram 服务，生产环境不设就走官方
    const tgBase = (env.TG_API_BASE || 'https://api.telegram.org').replace(/\/$/, '');
    const res = await fetch(`${tgBase}/bot${botToken}/sendMessage`, {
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

/** 原子 +1 并返回最新计数（单条 UPSERT ... RETURNING，并发不会丢计数） */
async function bumpThrottle(env, key, now) {
  const res = await env.DB.prepare(
    `INSERT INTO login_throttle (key, fails, first_ts, last_ts) VALUES (?1, 1, ?2, ?2)
     ON CONFLICT(key) DO UPDATE SET fails = fails + 1, last_ts = ?2
     RETURNING fails, first_ts, last_ts`,
  )
    .bind(key, now)
    .all();
  return (res.results || [])[0] || { fails: 1, first_ts: now, last_ts: now };
}

async function readThrottle(env, key) {
  return env.DB.prepare('SELECT fails, first_ts, last_ts FROM login_throttle WHERE key = ?').bind(key).first();
}

async function clearThrottle(env, key) {
  await env.DB.prepare('DELETE FROM login_throttle WHERE key = ?').bind(key).run();
}

/**
 * 全局失败计数的窗口判定：超过 10 分钟就整条清掉。
 * 登录流程和 /api/auth-config 必须共用这一个函数——两处各写一遍就会漂移
 * （曾经出现过：auth-config 说需要验证，实际登录已经不要求了）。
 */
async function globalThrottle(env, now = Date.now()) {
  const row = await readThrottle(env, 'global');
  if (row && now - (row.first_ts || 0) > GLOBAL_WINDOW_MS) {
    await clearThrottle(env, 'global');
    return { fails: 0, expired: true };
  }
  return { fails: row?.fails || 0, expired: false };
}

/** 校验 Turnstile token；未配置 secret 时返回 null 表示"不启用" */
async function verifyTurnstile(env, token, ip) {
  const secret = env.TURNSTILE_SECRET;
  if (!secret) return null;
  if (!token) return false;
  const url = env.TURNSTILE_VERIFY_URL || 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json().catch(() => ({}));
    return data?.success === true;
  } catch (e) {
    console.error('turnstile verify failed', e?.message);
    return false;
  }
}

async function requireAuth(c, next) {
  // 没配密钥时一律 500：绝不用仓库里的默认串继续验证令牌
  if (!sessionSecret(c.env)) return c.json({ error: NO_SECRET_MSG }, 500);
  if (!(await verifySessionToken(c.env, getCookie(c, 'aas_session')))) {
    return c.json({ error: '未授权访问' }, 401);
  }
  await next();
}

app.post('/api/login', async (c) => {
  // 没有密钥就不能签发令牌（不回落默认值）
  if (!sessionSecret(c.env)) return c.json({ error: NO_SECRET_MSG }, 500);

  const expectedPass = c.env.ADMIN_PASSWORD || '';
  if (!expectedPass) return c.json({ error: '服务端未设置 ADMIN_PASSWORD' }, 500);

  const body = await c.req.json().catch(() => ({}));
  const { username, password } = body || {};
  const now = Date.now();
  const ip = clientIp(c);
  const ipKey = `ip:${(await sha256Hex(ip)).slice(0, 24)}`;

  /* 第一层：单 IP 硬限。只影响这个来源，别人（包括管理员）不受牵连。 */
  const ipRow = await readThrottle(c.env, ipKey);
  if (ipRow && ipRow.fails >= IP_FAIL_LIMIT) {
    const until = (ipRow.last_ts || 0) + IP_LOCK_MS;
    if (until > now) {
      const retryAfter = Math.ceil((until - now) / 1000);
      return c.json({ error: `该来源尝试次数过多，请 ${retryAfter} 秒后再试`, retryAfter }, 429);
    }
    await clearThrottle(c.env, ipKey);
  }

  /* 第二层：全局层不做硬锁，只做挑战升级。
     计数是全局的，换 IP 也清不掉；但正常管理员最多多等几秒或过一次验证，不会被锁死。 */
  const { fails: globalFails } = await globalThrottle(c.env, now);

  if (globalFails >= GLOBAL_FAIL_SOFT_LIMIT) {
    if (c.env.TURNSTILE_SECRET && c.env.TURNSTILE_SITE_KEY) {
      const passed = await verifyTurnstile(c.env, body?.turnstileToken, ip);
      if (!passed) return c.json({ error: '需要完成人机验证', challenge: true }, 403);
    } else {
      // 没接 Turnstile 时退化为递增延迟，同样不区分 IP，所以换 IP 绕不开
      const over = Math.min(globalFails - GLOBAL_FAIL_SOFT_LIMIT, 4);
      const cap = Number(c.env.LOGIN_DELAY_MAX_MS) || GLOBAL_MAX_DELAY_MS;
      const delay = Math.min(cap, 500 * 2 ** over);
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  const okUser = await safeEqual(username, c.env.ADMIN_USERNAME || 'admin');
  const okPass = await safeEqual(password, expectedPass);

  if (okUser && okPass) {
    // 成功即清掉本 IP 的失败计数，并解除全局挑战
    await clearThrottle(c.env, ipKey);
    await clearThrottle(c.env, 'global');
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

  // 失败：IP 与全局各自原子 +1（UPSERT，不存在读-改-写窗口）
  await bumpThrottle(c.env, ipKey, now);
  await bumpThrottle(c.env, 'global', now);
  return c.json({ error: '用户名或密码错误' }, 401);
});

/** 登录页用：是否需要人机验证、Turnstile site key（都是公开信息） */
app.get('/api/auth-config', async (c) => {
  const { fails } = await globalThrottle(c.env);
  const enabled = Boolean(c.env.TURNSTILE_SECRET && c.env.TURNSTILE_SITE_KEY);
  const required = Boolean(fails >= GLOBAL_FAIL_SOFT_LIMIT && enabled);
  return c.json({
    turnstileSiteKey: enabled ? c.env.TURNSTILE_SITE_KEY : null,
    challengeRequired: required,
  });
});

app.post('/api/logout', async (c) => {
  deleteCookie(c, 'aas_session', { path: '/' });
  return c.json({ success: true });
});

app.get('/api/session', async (c) => {
  if (!sessionSecret(c.env)) return c.json({ error: NO_SECRET_MSG }, 500);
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
    state: row.state || null,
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
  const id = parseId(c.req.param('id'));
  if (!id) return c.json({ error: '监控项不存在' }, 404);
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
  const method = String(body?.method || 'GET').trim().toUpperCase() || 'GET';

  if (!name) return { error: '名称不能为空' };
  if (name.length > 100) return { error: '名称太长（最多 100 字）' };
  if (!['GET', 'HEAD', 'POST'].includes(method)) return { error: '请求方法只支持 GET / HEAD / POST' };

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

  const timeout = Math.min(60, Math.max(5, Number(body?.timeout) || 15));
  const retryCount = Math.max(0, Math.min(5, Math.floor(Number(body?.retryCount) || 0)));
  const retryInterval = Math.max(1, Math.min(30, Math.floor(Number(body?.retryInterval) || 3)));

  // 单次回调必须能在 CHECK_BUDGET_SEC 内结束，否则 cron-job.org 先超时、下一轮又触发，检查会重叠
  const worst = timeout * (retryCount + 1) + retryInterval * retryCount;
  if (worst > CHECK_BUDGET_SEC) {
    return {
      error: `超时 ${timeout}s × ${retryCount + 1} 次 + 间隔共约 ${worst}s，超过单次检查上限 ${CHECK_BUDGET_SEC}s：请调小超时或重试次数`,
    };
  }

  const expectStatus = String(body?.expectStatus || '2xx').trim() || '2xx';
  if (!isValidExpectStatus(expectStatus)) {
    return { error: '期望状态码格式不对：支持 2xx / 200 / 200-299，多个用逗号分隔' };
  }

  const keyword = String(body?.keyword || '').trim() || null;
  // HEAD 按 HTTP 定义没有响应体，关键字永远匹配不到 → 这种组合一存下去就是「注定失败」的监控
  if (method === 'HEAD' && keyword) {
    return { error: 'HEAD 请求没有响应体，不能配关键字：要么改成 GET，要么清空关键字' };
  }

  return {
    name,
    url,
    method,
    cron: built.cron,
    timezone: body?.timezone || DEFAULT_TZ,
    scheduleJson: JSON.stringify(built.schedule),
    timeout,
    expectStatus,
    keyword,
    retryCount,
    retryInterval,
    enabled: body?.enabled === false ? 0 : 1,
    alert: body?.alert === false ? 0 : 1,
    trigger,
  };
}

/** 期望状态码：2xx / 200 / 200-299，逗号分隔的任意组合；* 和 any 表示不校验 */
function isValidExpectStatus(rule) {
  const r = String(rule || '').trim().toLowerCase();
  if (!r || r === '*' || r === 'any') return true;
  return r.split(',').every((raw) => {
    const t = raw.trim();
    if (!t) return false;
    if (/^\d{3}$/.test(t)) return true;
    if (/^\dxx$/.test(t)) return true;
    const m = t.match(/^(\d{3})-(\d{3})$/);
    return Boolean(m) && Number(m[1]) <= Number(m[2]);
  });
}

/** 路由里的 :id 必须是正整数；Number('abc') 是 NaN，直接 bind 会让 D1 抛错变 500 */
function parseId(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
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
      v.method || 'GET',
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
  const id = parseId(c.req.param('id'));
  if (!id) return c.json({ error: '监控项不存在' }, 404);
  const body = await c.req.json().catch(() => ({}));
  const v = validateInput(body);
  if (v.error) return c.json({ error: v.error }, 400);

  const existing = await c.env.DB.prepare('SELECT * FROM monitors WHERE id = ?').bind(id).first();
  if (!existing) return c.json({ error: '监控项不存在' }, 404);

  await c.env.DB.prepare(
    `UPDATE monitors
        SET name = ?1, url = ?2, cron = ?3, timezone = ?4, schedule_json = ?5,
            timeout = ?6, expect_status = ?7, keyword = ?8, enabled = ?9, alert = ?10, trigger_mode = ?11,
            retry_count = ?12, retry_interval = ?13, method = ?14
      WHERE id = ?15`,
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
      v.method || 'GET',
      id,
    )
    .run();

  // 关掉告警时把还没发出去的清掉，免得以后重新打开时冒出一条旧通知
  if (!v.alert) {
    await c.env.DB.prepare('UPDATE monitors SET alert_pending = NULL WHERE id = ?').bind(id).run();
  }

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
  const id = parseId(c.req.param('id'));
  if (!id) return c.json({ error: '监控项不存在' }, 404);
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
  const id = parseId(c.req.param('id'));
  if (!id) return c.json({ error: '监控项不存在' }, 404);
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
  let remoteOps = 0;
  let skipped = 0;
  for (const row of rows) {
    // 直连（纳管）的远端任务是用户自己的，只解除纳管
    if (row.job_id && (row.trigger_mode || TRIGGER_CRONJOB) === TRIGGER_EXTERNAL) {
      notes.push(`#${row.id} 已解除纳管，远端任务 #${row.job_id} 保留`);
    } else if (row.job_id) {
      // 免费版单请求最多 50 个子请求：超出的远端任务留到下次，本地照删，不留半截
      if (remoteOps >= MAX_REMOTE_OPS) {
        skipped += 1;
        continue;
      }
      remoteOps += 1;
      try {
        await createClient(c.env).deleteJob(row.job_id);
      } catch (e) {
        if (e.status !== 404) warnings.push(`#${row.id} 本地已删，但远端删不掉：${e.message}`);
      }
    }
  }
  if (skipped) {
    warnings.push(
      `本地已删除 ${rows.length} 个，但远端还有 ${skipped} 个任务没删（单次最多 ${MAX_REMOTE_OPS} 个）：到「同步 cron-job.org」里清理孤儿任务`,
    );
  }

  await c.env.DB.batch([
    c.env.DB.prepare(`DELETE FROM checks WHERE monitor_id IN (${placeholders})`).bind(...ids),
    c.env.DB.prepare(`DELETE FROM monitors WHERE id IN (${placeholders})`).bind(...ids),
  ]);

  return c.json({ success: true, deleted: rows.length, warnings, notes });
});

app.post('/api/monitors/:id/test', requireAuth, async (c) => {
  const id = parseId(c.req.param('id'));
  if (!id) return c.json({ error: '监控项不存在' }, 404);
  const row = await c.env.DB.prepare('SELECT * FROM monitors WHERE id = ?').bind(id).first();
  if (!row) return c.json({ error: '监控项不存在' }, 404);

  const monitor = checkInputFromRow(row);
  const result = await runCheckWithRetry(monitor);
  // 手动测试也走状态机：站点挂了会真的推一条告警，
  // 不会出现「测出来是红的，但没人收到通知」这种错觉。
  await handleResult(c.env, row, result, 'manual');
  return c.json({ success: true, result, state: result.ok ? 'ok' : 'fail' });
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
/** 轮换 SESSION_SECRET 后，把全部 /api/hit 回调任务的 k 换成新密钥 */
app.post('/api/cron/rebuild-all', requireAuth, async (c) => {
  if (!sessionSecret(c.env)) return c.json({ error: NO_SECRET_MSG }, 500);
  if (!hasCronApi(c.env)) return c.json({ error: '未配置 CRONJOB_API_KEY' }, 400);

  const origin = new URL(c.req.url).origin;
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM monitors WHERE trigger_mode = 'cronjob' AND job_id IS NOT NULL ORDER BY id",
  ).all();
  const client = createClient(c.env);
  const rebuilt = [];
  const failed = [];
  const rows = results || [];
  // 免费版单请求 50 个子请求：超出部分下次再点，别让整批 502 变成「换了一半 key」
  const batch = rows.slice(0, MAX_REMOTE_OPS);

  for (const row of batch) {
    try {
      const monitor = {
        id: row.id,
        name: row.name,
        url: row.url,
        enabled: Boolean(row.enabled),
        timeout: row.timeout,
        retryCount: row.retry_count ?? 0,
        retryInterval: row.retry_interval ?? 3,
        schedule: JSON.parse(row.schedule_json || '{}'),
      };
      await client.updateJob(row.job_id, buildJobPayload({ ...monitor, hitKey: await hitKeyFor(c.env, row.id) }, origin));
      rebuilt.push({ id: row.id, jobId: row.job_id });
    } catch (e) {
      failed.push({ id: row.id, jobId: row.job_id, error: e.message });
    }
  }

  return c.json({
    success: failed.length === 0,
    total: rows.length,
    rebuilt: rebuilt.length,
    failed,
    remaining: rows.length - batch.length,
    nextSecretInUse: Boolean(nextSecret(c.env)),
  });
});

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
    showUrl: (await cfgGet(env, 'status_show_url', '0')) === '1',
    cronApi: hasCronApi(env),
    // 过渡期：NEXT 已设 = 新 key 已经生效、等着把主密钥换成它
    secretNextSet: Boolean(nextSecret(env)),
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
    // 存布尔值：早期这里存的是字符串 'true'/'false'，JSON 序列化后读回来是字符串，
    // 与 false 比较永远不等，导致开关关不掉（见 asBool 的兼容处理）
    await cfgSet(c.env, 'tg_push_enabled', body.tgPushEnabled);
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

/** 当前状态：优先读 state 列，老数据（该列为 NULL）用 last_ok 兜底 */
function stateOf(row) {
  if (row.state === 'ok' || row.state === 'fail') return row.state;
  if (row.last_ok === null || row.last_ok === undefined) return 'unknown';
  return row.last_ok ? 'ok' : 'fail';
}

function alertText(m, kind) {
  const status = m.last_status ? `HTTP ${m.last_status}` : '无响应';
  const dur = m.last_duration === null || m.last_duration === undefined ? '—' : `${m.last_duration} ms`;
  const when = hkString(m.last_ts);
  if (kind === 'recover') {
    return (
      `🟢 <b>已恢复</b>\n\n📌 <b>${escapeHtml(m.name)}</b>\n🌐 ${escapeHtml(m.url)}\n` +
      `✅ ${status} · ${dur}\n🕐 ${when}`
    );
  }
  const err = m.last_error ? ` · ${escapeHtml(m.last_error)}` : '';
  return (
    `🔴 <b>监控异常</b>\n\n📌 <b>${escapeHtml(m.name)}</b>\n🌐 ${escapeHtml(m.url)}\n` +
    `❌ ${status}${err}\n⏱ ${dur}\n🕐 ${when}`
  );
}

/**
 * 把一条待发告警真正发出去；成功才清 pending。
 * 失败就留在库里，由下一分钟 cron tick 补发——补发延迟与这个监控自己的检查间隔无关，
 * 1 分钟和 1 小时的任务都是最多等一分钟。
 */
async function flushAlert(env, m) {
  const kind = m.alert_pending === 'recover' ? 'recover' : 'fail';
  const r = await sendTelegram(env, alertText(m, kind));
  if (r.sent) {
    await env.DB.prepare('UPDATE monitors SET alert_pending = NULL, last_alert = ? WHERE id = ?')
      .bind(Date.now(), m.id)
      .run();
    return true;
  }
  // 全局推送是关着的：这条直接作废，别在库里留成陈年旧账，等用户开了又冒出来
  if (r.reason === 'disabled') {
    await env.DB.prepare('UPDATE monitors SET alert_pending = NULL WHERE id = ?').bind(m.id).run();
    return true;
  }
  // 其它失败：留在队列里，下一分钟的 tick 会补发。不在请求里 sleep 重试。
  return false;
}

/** 清空队列：每分钟 scheduled 里跑，也由每次检查顺带触发 */
async function drainAlerts(env) {
  const { results } = await env.DB.prepare(
    'SELECT * FROM monitors WHERE alert_pending IS NOT NULL AND alert = 1 ORDER BY last_ts LIMIT 5',
  ).all();

  let failed = 0;
  for (const m of results || []) {
    if (await flushAlert(env, m)) {
      failed = 0;
      continue;
    }
    // 连续几条都发不出去说明 Telegram 那边有问题，先停下，下一分钟再来
    if (++failed >= 3) break;
  }
}

/** 记录一次检查 + 状态跃迁告警（cron-job.org / CF / 手动 共用） */
async function handleResult(env, row, result, source) {
  await recordCheck(env, row, result, source);

  try {
    const prev = stateOf(row);
    const next = result.ok ? 'ok' : 'fail';
    const ts = result.checkedAt || Date.now();

    // 状态没变：只补 state 列（老数据为 NULL），不动 alert_pending ——
    // 上一轮没发出去的告警还得留在队列里，不能被这次「状态没变」清掉。
    if (next === prev) {
      await env.DB.prepare('UPDATE monitors SET state = ?1 WHERE id = ?2 AND last_ts = ?3 AND state IS NOT ?1')
        .bind(next, row.id, ts)
        .run();
      return;
    }

    const pending = row.alert ? (next === 'fail' ? 'fail' : 'recover') : null;

    // 第一次检查就成功：没有「故障」可恢复，不该推「已恢复」。
    // 只补写 state 列，不碰 alert_pending。
    if (prev === 'unknown' && next === 'ok') {
      await env.DB.prepare('UPDATE monitors SET state = ?1 WHERE id = ?2 AND last_ts = ?3')
        .bind(next, row.id, ts)
        .run();
      return;
    }

    // 只有「当前最新结果」的写入者才能改状态：并发检查时晚到的旧结果不会重复推送
    const upd = await env.DB.prepare(
      'UPDATE monitors SET state = ?1, alert_pending = ?2 WHERE id = ?3 AND last_ts = ?4',
    )
      .bind(next, pending, row.id, ts)
      .run();
    if (!upd.meta?.changes) return;
    if (!pending) return;

    // 当次就发一次；失败留给下一分钟的 tick 补发
    const fresh = await env.DB.prepare('SELECT * FROM monitors WHERE id = ?').bind(row.id).first();
    if (fresh) await flushAlert(env, fresh);
  } catch (e) {
    console.error('alert failed', e?.message);
  }
}

/**
 * CF 触发：每分钟 tick 一次。
 *
 * 命中数超过单轮上限时不静默丢弃，而是写进 config 的 cf_pending 队列顺延到下一分钟，
 * 下一轮优先执行队列里的（按原定时间先进先出），保证不会有人永远排不上。
 */
async function runCfChecks(env, at = new Date()) {
  const now = at.getTime();

  const pendingRaw = await cfgGet(env, 'cf_pending', []);
  const pending = new Map(); // id -> 原定执行时间
  for (const p of Array.isArray(pendingRaw) ? pendingRaw : []) {
    const id = Number(p?.id);
    if (Number.isInteger(id) && id > 0) pending.set(id, Number(p?.at) || 0);
  }

  const { results } = await env.DB.prepare(
    "SELECT * FROM monitors WHERE trigger_mode = 'cf' AND enabled = 1 ORDER BY id",
  ).all();
  const byId = new Map((results || []).map((r) => [r.id, r]));

  // 本轮新命中的排到队尾；已在队列里的保留原定时间，保证先来先跑
  for (const row of results || []) {
    if (cronMatches(row.cron, at, row.timezone || DEFAULT_TZ) && !pending.has(row.id)) {
      pending.set(row.id, now);
    }
  }

  // 已删除 / 暂停 / 改了触发方式的不再排
  for (const id of [...pending.keys()]) if (!byId.has(id)) pending.delete(id);

  const queue = [...pending.entries()].sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const stale = queue.filter(([, ts]) => now - ts > CF_PENDING_TTL_MS).map(([id]) => id);
  if (stale.length) {
    for (const id of stale) pending.delete(id);
    console.warn(`cf tick：丢弃 ${stale.length} 个超过 1 小时未执行的陈旧任务`);
  }

  const ordered = [...pending.entries()].sort((a, b) => a[1] - b[1] || a[0] - b[0]).map(([id]) => id);
  const runIds = ordered.slice(0, CF_MAX_PER_TICK);
  const restIds = ordered.slice(CF_MAX_PER_TICK);

  if (restIds.length) {
    const kept = restIds.slice(0, CF_PENDING_MAX).map((id) => ({ id, at: pending.get(id) }));
    const dropped = restIds.length - kept.length;
    if (dropped > 0) {
      console.error(`cf_pending 超过上限 ${CF_PENDING_MAX}，丢弃 ${dropped} 个（CF 监控太多或 cron 过于密集）`);
    }
    console.warn(
      `cf tick ${at.toISOString()}：本轮执行 ${runIds.length} 个，积压 ${restIds.length} 个顺延到下一分钟`,
    );
    await cfgSet(env, 'cf_pending', kept);
  } else if (pendingRaw.length) {
    await cfgSet(env, 'cf_pending', []);
  }

  if (!runIds.length) return 0;

  const due = runIds.map((id) => byId.get(id)).filter(Boolean);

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

/**
 * cron-job.org 的回调入口。
 *
 * 一律返回 200：cron-job.org 对连续非 2xx 的 job 会自动停用，
 * 真出问题时用 body.ok=false + error 表达，日志里留痕，别让远端把 job 关掉。
 */
app.get('/api/hit', async (c) => {
  const id = Number(c.req.query('id'));
  const key = c.req.query('k') || '';

  if (!Number.isFinite(id) || id <= 0) {
    console.warn('hit: 非法 id', c.req.query('id'));
    return c.json({ ok: false });
  }

  let matched = false;
  try {
    matched = await hitKeyMatches(c.env, id, key);
  } catch (e) {
    console.error('hit: 验签异常', e?.message);
    return c.json({ ok: false });
  }
  if (!matched) {
    console.warn('hit: 验签失败', id);
    return c.json({ ok: false });
  }

  const row = await c.env.DB.prepare('SELECT * FROM monitors WHERE id = ?').bind(id).first();
  if (!row) {
    console.warn('hit: 监控项不存在', id);
    return c.json({ ok: false });
  }
  if (!row.enabled) return c.json({ ok: true, skipped: 'disabled' });

  const monitor = checkInputFromRow(row);
  const result = await runCheckWithRetry(monitor);
  await handleResult(c.env, row, result, 'cron-job.org');

  return c.json({ ok: result.ok, status: result.status, duration: result.duration, attempts: result.attempts });
});

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
}

/* ------------------------------------------------------------------ *
 * 状态页数据（公开，不含敏感字段）
 * ------------------------------------------------------------------ */

app.get('/api/status', async (c) => {
  const showUrl = (await cfgGet(c.env, 'status_show_url', '0')) === '1';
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
      // 成功率：心跳条上这批检查（最近 40 次）里正常的占比
      rate: s.rate ?? null,
      rateOk: s.rateOk || 0,
      rateTotal: s.rateTotal || 0,
      rateMs: s.rateMs ?? null,
      heartbeat: s.heartbeat || [],
    };
  });

  const up = monitors.filter((m) => m.enabled && m.last?.ok === true).length;
  const down = monitors.filter((m) => m.enabled && m.last && m.last.ok === false).length;
  const paused = monitors.filter((m) => !m.enabled).length;

  return c.json(
    {
      monitors,
      summary: { up, down, paused, total: monitors.length },
      showUrl,
      now: Date.now(),
    },
    200,
    { 'Cache-Control': 'public, max-age=5' },
  );
});

/**
 * 导出配置：给「换实例 / 重建 / 备份」用。
 * 只导出监控项和非敏感设置，Bot Token、密钥一律不出现在这里。
 */
app.get('/api/export', requireAuth, async (c) => {
  const { results } = await c.env.DB.prepare('SELECT * FROM monitors ORDER BY sort_order, id').all();
  const monitors = (results || []).map((r) => ({
    name: r.name,
    url: r.url,
    method: r.method || 'GET',
    cron: r.cron,
    timezone: r.timezone,
    timeout: r.timeout,
    expectStatus: r.expect_status,
    keyword: r.keyword,
    retryCount: r.retry_count ?? 0,
    retryInterval: r.retry_interval ?? 3,
    enabled: Boolean(r.enabled),
    alert: Boolean(r.alert),
    trigger: r.trigger_mode || TRIGGER_CRONJOB,
  }));

  const settings = {
    showUrl: (await cfgGet(c.env, 'status_show_url', '0')) === '1',
    tgChatId: (await cfgGet(c.env, 'tg_chat_id', '')) || '',
    tgPushEnabled: asBool(await cfgGet(c.env, 'tg_push_enabled', true), true),
  };

  return c.json({ version: 1, exportedAt: Date.now(), settings, monitors }, 200, {
    'Content-Disposition': 'attachment; filename="cron-job-export.json"',
  });
});

/**
 * 导入配置：接受 GET /api/export 产出的 JSON，按「名称 + 地址」去重。
 * 远端任务按文件里的 enabled 状态创建（暂停的就建成暂停的），不会偷偷跑起来。
 * 单次最多给 cron-job.org 建 IMPORT_JOB_LIMIT 个任务（PUT /jobs 限 5 次/分钟），
 * 超出的先落本地并标成「远端任务已消失」，页面上一键重建即可。
 */
app.post('/api/import', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => null);
  const list = Array.isArray(body?.monitors) ? body.monitors : Array.isArray(body) ? body : null;
  if (!list) return c.json({ error: '文件格式不对：缺少 monitors 数组' }, 400);
  if (!list.length) return c.json({ error: '文件里没有监控项' }, 400);
  if (list.length > IMPORT_MAX_MONITORS) {
    return c.json({ error: `一次最多导入 ${IMPORT_MAX_MONITORS} 个监控` }, 400);
  }

  const origin = new URL(c.req.url).origin;
  const { results } = await c.env.DB.prepare('SELECT name, url FROM monitors').all();
  const seen = new Set((results || []).map((r) => `${r.name}\u0000${r.url}`));

  let created = 0;
  let skipped = 0;
  let jobs = 0;
  let needsJob = 0;
  const failed = [];

  for (const raw of list) {
    const v = validateInput(raw);
    if (v.error) {
      failed.push({ name: String(raw?.name || '(未命名)'), error: v.error });
      continue;
    }

    const key = `${v.name}\u0000${v.url}`;
    if (seen.has(key)) {
      skipped++;
      continue;
    }
    seen.add(key);

    const id = await insertMonitorRow(c.env, v);
    created++;

    if (v.trigger !== TRIGGER_CRONJOB) continue;

    if (jobs >= IMPORT_JOB_LIMIT) {
      await c.env.DB.prepare('UPDATE monitors SET job_missing = 1 WHERE id = ?').bind(id).run();
      needsJob++;
      continue;
    }
    try {
      const jobId = await pushJobToCron(
        c.env,
        {
          id,
          name: v.name,
          url: v.url,
          enabled: v.enabled,
          timeout: v.timeout,
          retryCount: v.retryCount,
          retryInterval: v.retryInterval,
          schedule: JSON.parse(v.scheduleJson),
        },
        origin,
      );
      await c.env.DB.prepare('UPDATE monitors SET job_id = ?, job_missing = 0 WHERE id = ?').bind(jobId, id).run();
      jobs++;
    } catch (e) {
      await c.env.DB.prepare('UPDATE monitors SET job_missing = 1 WHERE id = ?').bind(id).run();
      needsJob++;
      failed.push({ name: v.name, error: `同步到 cron-job.org 失败：${e.message}` });
    }
  }

  // 设置项：只恢复非敏感项，Bot Token 永远不从文件里读
  let settingsRestored = false;
  const s = body?.settings;
  if (s && typeof s === 'object') {
    if (typeof s.showUrl === 'boolean') {
      await cfgSet(c.env, 'status_show_url', s.showUrl ? '1' : '0');
      settingsRestored = true;
    }
    if (typeof s.tgChatId === 'string' && s.tgChatId.trim()) {
      await cfgSet(c.env, 'tg_chat_id', s.tgChatId.trim());
      settingsRestored = true;
    }
    if (typeof s.tgPushEnabled === 'boolean') {
      await cfgSet(c.env, 'tg_push_enabled', s.tgPushEnabled);
      settingsRestored = true;
    }
  }

  return c.json({ success: true, created, skipped, jobs, needsJob, settingsRestored, failed });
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

    // 每分钟：把没发出去的告警补发掉（与监控自己的检查周期无关）
    ctx.waitUntil(drainAlerts(env).catch((e) => console.error('alert drain failed', e?.message)));

    // 每天 03:00：自动核对 cron-job.org 上的任务是否还在
    if (cronMatches(SYNC_CRON, at, DEFAULT_TZ)) {
      ctx.waitUntil(markMissingJobs(env).catch((e) => console.error('auto sync failed', e?.message)));
    }

    // 每天 04:00：每个监控只留最近 50 条检查记录 + 清过期的登录限流记录
    if (cronMatches(env.CLEANUP_CRON || CLEANUP_CRON, at, DEFAULT_TZ)) {
      ctx.waitUntil(
        cleanupChecks(env.DB)
          .then((r) => console.log(`cleanup: 删掉 ${r.deleted} 条检查记录（${r.rounds} 轮）`))
          .catch((e) => console.error('cleanup failed', e?.message)),
      );
      ctx.waitUntil(
        cleanupThrottle(env.DB)
          .then((n) => n && console.log(`cleanup: 删掉 ${n} 条过期限流记录`))
          .catch((e) => console.error('throttle cleanup failed', e?.message)),
      );
    }
  },
};

export const __testing = { describeCron, stringifyCron, buildSchedule, cronMatches, hkString };
