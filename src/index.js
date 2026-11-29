/**
 * Auto-access-system —— Cloudflare Workers 版
 *
 * 原项目 (eooce/Auto-access-system) 是 Express + node-cron + 本地 JSON 文件，
 * 这里改写为：Hono 路由 + D1 存储 + Cron Triggers / 外部 tick 触发。
 *
 * 调度模型：
 *   - CF Cron Trigger（每分钟）和/或 cron-job.org 调用 GET /api/tick
 *   - tick 只做「查到期 + 原子抢占」，秒回 200
 *   - 真正的抓取放在 ctx.waitUntil() 里跑（响应后最多 30 秒）
 */

import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';

const app = new Hono();

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

const HK_OFFSET_MS = 8 * 60 * 60 * 1000; // Asia/Hong_Kong = UTC+8，无夏令时

const MODE_LABELS = {
  '24h_2m': '24小时访问(每2分钟)',
  '24h_5m': '24小时访问(每5分钟)',
  '24h_10m': '24小时访问(每10分钟)',
  '24h_30m': '24小时访问(每30分钟)',
  '24h_1h': '24小时访问(每1小时)',
  scheduled: '定时访问(每2分钟,1:00-6:00暂停)',
};

const INTERVAL_MS = {
  '24h_2m': 2 * 60 * 1000,
  '24h_5m': 5 * 60 * 1000,
  '24h_10m': 10 * 60 * 1000,
  '24h_30m': 30 * 60 * 1000,
  '24h_1h': 60 * 60 * 1000,
  scheduled: 2 * 60 * 1000,
};

const VALID_TYPES = new Set(Object.keys(MODE_LABELS));
const VALID_TYPES_ALIAS = new Set([...VALID_TYPES, '24h']); // 兼容旧数据里的 '24h'

const VISIT_TIMEOUT_MS = 8000;      // 单次抓取超时
const CONCURRENCY = 20;             // 并发数
const MAX_VISITS_PER_TICK = 40;     // 单次 tick 抓取上限（subrequest 50 保护）
const ALERT_COOLDOWN_MS = 10 * 60 * 1000; // 同一 URL 告警冷却
const LOG_RETENTION_MS = 72 * 60 * 60 * 1000;
const TICK_MIN_GAP_MS = 20 * 1000;  // 双触发去重
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_LOGIN_FAILS = 5;
const LOGIN_LOCK_MS = 5 * 60 * 1000;

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.8059.39 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.8059.40 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.8059.39 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36 Edg/154.0.4258.62',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:157.0) Gecko/20100101 Firefox/157.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:157.0) Gecko/20100101 Firefox/157.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.6 Safari/605.1.15',
  'Mozilla/5.0 (iPad; CPU OS 26_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.6 Mobile/15E148 Safari/604.1',
];

const VISIT_HEADERS = {
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.5',
  'Upgrade-Insecure-Requests': '1',
  'Cache-Control': 'max-age=0',
};

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

const encoder = new TextEncoder();

function hkDate(ts = Date.now()) {
  return new Date(ts + HK_OFFSET_MS);
}

function hkString(ts = Date.now()) {
  // 'YYYY-MM-DD HH:mm:ss'，前端直接展示
  return hkDate(ts).toISOString().slice(0, 19).replace('T', ' ');
}

function hkHour(ts = Date.now()) {
  return hkDate(ts).getUTCHours();
}

function normalizeType(type) {
  return type === '24h' ? '24h_2m' : type;
}

function is24hType(type) {
  return type === '24h' || type.startsWith('24h_');
}

function getModeLabel(type) {
  return MODE_LABELS[type] || type;
}

function b64urlEncode(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 常数时间字符串比较（先各自哈希，避免长度泄露） */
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
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return b64urlEncode(new Uint8Array(sig));
}

function sessionSecret(env) {
  return env.SESSION_SECRET || 'insecure-dev-secret-change-me';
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
  const expStr = raw.slice(0, idx);
  const sig = raw.slice(idx + 1);
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const expect = await hmacSign(sessionSecret(env), `session.${exp}`);
  return safeEqual(sig, expect);
}

/* ------------------------------------------------------------------ *
 * config 表读写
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

async function cfgDel(env, key) {
  await env.DB.prepare('DELETE FROM config WHERE key = ?').bind(key).run();
}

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
      const body = await res.text();
      console.error('telegram failed', res.status, body.slice(0, 200));
      return { sent: false, reason: `http ${res.status}` };
    }
    return { sent: true };
  } catch (e) {
    console.error('telegram error', e?.message);
    return { sent: false, reason: String(e?.message || e) };
  }
}

/* ------------------------------------------------------------------ *
 * 自动建表（幂等）
 *
 * 忘了跑 `wrangler d1 execute --remote --file=schema.sql` 时，
 * Worker 第一次被请求就自己把表建好，避免 no such table 直接 500。
 * 每个 isolate 只执行一次。
 * ------------------------------------------------------------------ */

let schemaReady = null;

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS urls (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    url        TEXT    NOT NULL,
    name       TEXT    NOT NULL,
    type       TEXT    NOT NULL DEFAULT '24h_2m',
    active     INTEGER NOT NULL DEFAULT 1,
    last_run   INTEGER NOT NULL DEFAULT 0,
    next_run   INTEGER NOT NULL DEFAULT 0,
    last_alert INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_urls_active ON urls(active, type)`,
  `CREATE INDEX IF NOT EXISTS idx_urls_next ON urls(active, next_run)`,
  `CREATE TABLE IF NOT EXISTS logs (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    url       TEXT    NOT NULL,
    status    TEXT,
    type      TEXT,
    ts        INTEGER NOT NULL,
    timestamp TEXT    NOT NULL,
    error     TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(ts DESC)`,
  `CREATE TABLE IF NOT EXISTS config (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
];

async function ensureSchema(env) {
  if (!env.DB) return;
  if (!schemaReady) {
    schemaReady = env.DB.batch(SCHEMA_STATEMENTS.map((sql) => env.DB.prepare(sql)))
      .then(() => true)
      .catch((e) => {
        schemaReady = null; // 失败不缓存，下次请求重试
        console.error('ensureSchema failed', e?.message);
        throw e;
      });
  }
  return schemaReady;
}

/* ------------------------------------------------------------------ *
 * 抓取
 * ------------------------------------------------------------------ */

function classifyError(err) {
  const name = err?.name || '';
  const msg = String(err?.message || err || '');
  if (name === 'TimeoutError' || /timed? ?out/i.test(msg)) return 'ETIMEDOUT';
  if (/dns|resolve|getaddrinfo|ENOTFOUND/i.test(msg)) return 'ENOTFOUND';
  if (/refused|ECONNREFUSED/i.test(msg)) return 'ECONNREFUSED';
  if (/certificate|tls|ssl/i.test(msg)) return 'CERTERROR';
  return 'ERROR';
}

async function visitOnce(env, row) {
  const started = Date.now();
  let status = 0;
  let errorText = null;

  try {
    const res = await fetch(row.url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        ...VISIT_HEADERS,
        'User-Agent': USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)],
      },
      signal: AbortSignal.timeout(VISIT_TIMEOUT_MS),
    });
    status = res.status;
    // 必须消费/取消 body，否则 Workers 会报 stalled response
    if (res.body) {
      try {
        await res.body.cancel();
      } catch {
        /* ignore */
      }
    }
  } catch (e) {
    status = classifyError(e);
    errorText = String(e?.message || e);
  }

  return {
    id: row.id,
    url: row.url,
    type: row.type,
    status,
    error: errorText,
    ts: started,
    timestamp: hkString(started),
    elapsed: Date.now() - started,
    failed: errorText !== null || (typeof status === 'number' && status >= 400),
  };
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = new Array(Math.min(limit, items.length || 1)).fill(null).map(async () => {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/** 执行一批访问：写日志 + 失败告警 */
async function executeVisits(env, rows) {
  if (!rows.length) return [];

  const deadline = Date.now() + 25 * 1000; // waitUntil 30s 上限内的安全边界

  const results = await mapLimit(rows, CONCURRENCY, async (row) => {
    if (Date.now() > deadline) {
      return {
        id: row.id,
        url: row.url,
        type: row.type,
        status: 'SKIPPED',
        error: 'tick 时间预算耗尽，顺延到下一次',
        ts: Date.now(),
        timestamp: hkString(),
        failed: false,
        skipped: true,
      };
    }
    return visitOnce(env, row);
  });

  const logged = results.filter((r) => !r.skipped);

  // 批量写日志
  if (logged.length) {
    const stmts = logged.map((r) =>
      env.DB.prepare(
        'INSERT INTO logs (url, status, type, ts, timestamp, error) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
      ).bind(r.url, String(r.status), r.type, r.ts, r.timestamp, r.error),
    );
    try {
      await env.DB.batch(stmts);
    } catch (e) {
      console.error('写日志失败', e?.message);
    }
  }

  // 失败告警（同一 URL 10 分钟冷却）
  const failures = logged.filter((r) => r.failed);
  if (failures.length) {
    const now = Date.now();
    for (const r of failures) {
      if (!r.id) continue;
      const row = rows.find((x) => x.id === r.id);
      if (row && now - (row.last_alert || 0) < ALERT_COOLDOWN_MS) continue;
      await env.DB.prepare('UPDATE urls SET last_alert = ? WHERE id = ?').bind(now, r.id).run();
      await sendTelegram(
        env,
        `📣 <b>自动访问系统通知</b>\n\n` +
          `🔗 <b>URL:</b> ${r.url}\n` +
          `📊 <b>访问模式:</b> ${getModeLabel(r.type)}\n` +
          `❌ <b>错误状态:</b> ${r.status}\n` +
          `💬 <b>错误信息:</b> ${r.error || 'HTTP ' + r.status}\n` +
          `⏰ <b>时间:</b> ${r.timestamp}`,
      );
    }
  }

  return results;
}

/* ------------------------------------------------------------------ *
 * 调度核心
 * ------------------------------------------------------------------ */

/** 该类型此刻是否应该访问（scheduled 在 01:00-06:00 暂停） */
function withinSchedule(type, ts) {
  if (normalizeType(type) !== 'scheduled') return true;
  const h = hkHour(ts);
  return !(h >= 1 && h < 6);
}

/**
 * 找出到期 URL 并原子抢占（UPDATE ... WHERE last_run <= 阈值）。
 * 抢占成功的才返回，天然幂等：CF cron 和 cron-job.org 同时打也不会重复访问。
 */
async function claimDue(env, now = Date.now()) {
  // 只扫 next_run 已到期的行（走 idx_urls_next），不再每次全表扫
  const { results } = await env.DB.prepare(
    'SELECT id, url, name, type, active, last_run, next_run, last_alert FROM urls WHERE active = 1 AND next_run <= ?1 ORDER BY next_run',
  )
    .bind(now)
    .all();

  const due = [];
  for (const row of results) {
    const type = normalizeType(row.type);
    // scheduled 模式 01:00-06:00 暂停：不抢占，直接把 next_run 推到 06:00
    if (!withinSchedule(type, now)) {
      const next = nextSixAm(now);
      await env.DB.prepare('UPDATE urls SET next_run = ?1 WHERE id = ?2 AND next_run <= ?3')
        .bind(next, row.id, now)
        .run();
      continue;
    }
    due.push({ ...row, type });
  }

  const limited = due.slice(0, Number(env.MAX_VISITS_PER_TICK || MAX_VISITS_PER_TICK));

  const claimed = [];
  if (limited.length) {
    // 原子抢占：next_run <= now 才更新，CF cron 与 cron-job.org 同时打也不会重复访问
    const stmts = limited.map((row) => {
      const interval = INTERVAL_MS[row.type] ?? INTERVAL_MS['24h_2m'];
      return env.DB.prepare(
        'UPDATE urls SET last_run = ?1, next_run = ?2 WHERE id = ?3 AND next_run <= ?1',
      ).bind(now, now + interval, row.id);
    });
    const res = await env.DB.batch(stmts);
    res.forEach((r, i) => {
      if ((r.meta?.changes ?? 0) > 0) claimed.push(limited[i]);
    });
  }

  return claimed;
}

/** 下一个香港时间 06:00 的时间戳 */
function nextSixAm(now) {
  const d = hkDate(now);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const day = d.getUTCDate();
  let next = Date.UTC(y, m, day, 6, 0, 0) - HK_OFFSET_MS;
  if (next <= now) next = Date.UTC(y, m, day + 1, 6, 0, 0) - HK_OFFSET_MS;
  return next;
}

async function maybeCleanupLogs(env, now) {
  const last = await cfgGet(env, 'last_cleanup', 0);
  if (now - last < 6 * 60 * 60 * 1000) return;
  await cfgSet(env, 'last_cleanup', now);
  await env.DB.prepare('DELETE FROM logs WHERE ts < ?').bind(now - LOG_RETENTION_MS).run();
}

/* ------------------------------------------------------------------ *
 * 鉴权中间件
 * ------------------------------------------------------------------ */

async function requireAuth(c, next) {
  const token = getCookie(c, 'aas_session');
  if (!(await verifySessionToken(c.env, token))) {
    return c.json({ error: '未授权访问' }, 401);
  }
  await next();
}

/* ------------------------------------------------------------------ *
 * 认证接口
 * ------------------------------------------------------------------ */

app.post('/api/login', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { username, password } = body || {};
  const now = Date.now();

  const lock = (await cfgGet(c.env, 'login_lock', null)) || { fails: 0, until: 0 };
  if (lock.until > now) {
    const wait = Math.ceil((lock.until - now) / 1000);
    return c.json({ error: `尝试次数过多，请 ${wait} 秒后再试` }, 429);
  }

  const expectedUser = c.env.ADMIN_USERNAME || 'admin';
  const expectedPass = c.env.ADMIN_PASSWORD || '';

  if (!expectedPass) {
    return c.json({ error: '服务端未设置 ADMIN_PASSWORD，请先配置 secret' }, 500);
  }

  const okUser = await safeEqual(username, expectedUser);
  const okPass = await safeEqual(password, expectedPass);

  if (okUser && okPass) {
    await cfgSet(c.env, 'login_lock', { fails: 0, until: 0 });
    const token = await makeSessionToken(c.env);
    const isHttps = new URL(c.req.url).protocol === 'https:';
    setCookie(c, 'aas_session', token, {
      httpOnly: true,
      secure: isHttps, // 本地 wrangler dev 走 http，生产走 https
      sameSite: 'Lax',
      path: '/',
      maxAge: Math.floor(SESSION_TTL_MS / 1000),
    });
    return c.json({ success: true, message: '登录成功' });
  }

  const fails = (lock.fails || 0) + 1;
  const until = fails >= MAX_LOGIN_FAILS ? now + LOGIN_LOCK_MS : 0;
  await cfgSet(c.env, 'login_lock', { fails: until ? 0 : fails, until });
  return c.json({ error: '用户名或密码错误' }, 401);
});

app.post('/api/logout', async (c) => {
  deleteCookie(c, 'aas_session', { path: '/' });
  return c.json({ success: true, message: '登出成功' });
});

/* ------------------------------------------------------------------ *
 * URL 管理
 * ------------------------------------------------------------------ */

function toApiUrl(row) {
  return {
    id: row.id,
    url: row.url,
    name: row.name,
    type: normalizeType(row.type),
    active: Boolean(row.active),
  };
}

function validateUrlInput({ url, name, type }) {
  if (!url || !name || !type) return '缺少必要参数';
  if (!VALID_TYPES_ALIAS.has(type)) return `未知的访问模式: ${type}`;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return 'URL 格式不正确';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '仅支持 http/https';
  return null;
}

app.get('/api/urls', requireAuth, async (c) => {
  const { results } = await c.env.DB.prepare(
    'SELECT id, url, name, type, active FROM urls ORDER BY id',
  ).all();
  const list = results.map(toApiUrl);
  return c.json({
    urls: list.filter((u) => is24hType(u.type)),
    scheduledUrls: list.filter((u) => u.type === 'scheduled'),
  });
});

app.post('/api/urls', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { url, name, type } = body || {};
  const err = validateUrlInput({ url, name, type });
  if (err) return c.json({ error: err }, 400);

  const now = Date.now();
  const res = await c.env.DB.prepare(
    'INSERT INTO urls (url, name, type, active, last_run, next_run, last_alert, created_at) VALUES (?1, ?2, ?3, 1, 0, 0, 0, ?4)',
  )
    .bind(url, name, normalizeType(type), now)
    .run();

  const id = res.meta?.last_row_id;
  return c.json({ success: true, url: { id, url, name, type: normalizeType(type), active: true } });
});

app.post('/api/urls/batch', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const list = body?.urls;
  if (!Array.isArray(list) || list.length === 0) {
    return c.json({ error: '缺少有效的URL数据' }, 400);
  }
  if (list.length > 200) {
    return c.json({ error: '单次最多添加 200 个 URL' }, 400);
  }

  const now = Date.now();
  const errors = [];
  const valid = [];
  for (const item of list) {
    const { url, name, type, active = true } = item || {};
    const err = validateUrlInput({ url, name, type });
    if (err) {
      errors.push(`URL数据不完整(${err}): ${JSON.stringify(item)}`);
      continue;
    }
    valid.push({ url, name, type: normalizeType(type), active: active ? 1 : 0 });
  }

  if (!valid.length) {
    return c.json({ error: '部分URL添加失败', errors, added: [] }, 400);
  }

  const stmts = valid.map((v) =>
    c.env.DB.prepare(
      'INSERT INTO urls (url, name, type, active, last_run, next_run, last_alert, created_at) VALUES (?1, ?2, ?3, ?4, 0, 0, 0, ?5)',
    ).bind(v.url, v.name, v.type, v.active, now),
  );
  const res = await c.env.DB.batch(stmts);
  const added = valid.map((v, i) => ({ id: res[i]?.meta?.last_row_id, ...v, active: Boolean(v.active) }));

  if (errors.length) {
    return c.json({ error: '部分URL添加失败', errors, added }, 400);
  }
  return c.json({ success: true, message: `成功批量添加 ${added.length} 个URL`, urls: added });
});

app.delete('/api/urls/:id', requireAuth, async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isFinite(id)) return c.json({ error: 'URL不存在' }, 404);
  const res = await c.env.DB.prepare('DELETE FROM urls WHERE id = ?').bind(id).run();
  if ((res.meta?.changes ?? 0) === 0) return c.json({ error: 'URL不存在' }, 404);
  return c.json({ success: true });
});

app.put('/api/urls/:id', requireAuth, async (c) => {
  const id = Number(c.req.param('id'));
  const body = await c.req.json().catch(() => ({}));
  if (typeof body?.active !== 'boolean') {
    return c.json({ error: '缺少必要参数' }, 400);
  }
  const res = await c.env.DB.prepare('UPDATE urls SET active = ?1, next_run = CASE WHEN ?1 = 1 THEN 0 ELSE next_run END WHERE id = ?2')
    .bind(body.active ? 1 : 0, id)
    .run();
  if ((res.meta?.changes ?? 0) === 0) return c.json({ error: 'URL不存在' }, 404);
  const row = await c.env.DB.prepare('SELECT id, url, name, type, active FROM urls WHERE id = ?')
    .bind(id)
    .first();
  return c.json({ success: true, url: toApiUrl(row) });
});

app.put('/api/urls/:id/edit', requireAuth, async (c) => {
  const id = Number(c.req.param('id'));
  const body = await c.req.json().catch(() => ({}));
  const { url, name, type } = body || {};
  const err = validateUrlInput({ url, name, type });
  if (err) return c.json({ error: err }, 400);

  const res = await c.env.DB.prepare('UPDATE urls SET url = ?1, name = ?2, type = ?3, next_run = 0 WHERE id = ?4')
    .bind(url, name, normalizeType(type), id)
    .run();
  if ((res.meta?.changes ?? 0) === 0) return c.json({ error: 'URL不存在' }, 404);
  const row = await c.env.DB.prepare('SELECT id, url, name, type, active FROM urls WHERE id = ?')
    .bind(id)
    .first();
  return c.json({ success: true, url: toApiUrl(row) });
});

/* ------------------------------------------------------------------ *
 * 日志
 * ------------------------------------------------------------------ */

app.get('/api/logs', requireAuth, async (c) => {
  const page = Math.max(1, Number(c.req.query('page')) || 1);
  const limit = Math.min(200, Math.max(1, Number(c.req.query('limit')) || 50));
  const offset = (page - 1) * limit;

  const [rows, total] = await Promise.all([
    c.env.DB.prepare(
      'SELECT id, url, status, type, ts, timestamp, error FROM logs ORDER BY ts DESC, id DESC LIMIT ?1 OFFSET ?2',
    )
      .bind(limit, offset)
      .all(),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM logs').first(),
  ]);

  const logs = rows.results.map((r) => ({
    id: r.id,
    url: r.url,
    status: /^\d+$/.test(String(r.status)) ? Number(r.status) : r.status,
    type: r.type,
    timestamp: r.timestamp,
    error: r.error || null,
  }));

  return c.json({ logs, total: total?.n ?? 0, page, limit });
});

app.delete('/api/logs', requireAuth, async (c) => {
  await c.env.DB.prepare('DELETE FROM logs').run();
  return c.json({ success: true, message: '日志已清空' });
});

/* ------------------------------------------------------------------ *
 * Telegram 配置
 * ------------------------------------------------------------------ */

app.get('/api/telegram/status', requireAuth, async (c) => {
  const cfg = await telegramConfig(c.env);
  return c.json({
    enabled: cfg.configured,
    pushEnabled: cfg.pushEnabled,
    hasChatId: Boolean(cfg.chatId),
    hasBotToken: Boolean(cfg.botToken),
  });
});

app.post('/api/telegram/config', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { chatId, botToken } = body || {};
  if (!chatId || !botToken) {
    return c.json({ error: 'Chat ID和Bot Token都必须提供' }, 400);
  }

  await cfgSet(c.env, 'tg_chat_id', String(chatId).trim());
  await cfgSet(c.env, 'tg_bot_token', String(botToken).trim());

  const result = await sendTelegram(
    c.env,
    `✅ <b>Telegram配置成功</b>\n\n🎯 这是一条测试消息，确认配置已生效\n⏰ 配置时间: ${hkString()}`,
  );

  if (!result.sent) {
    return c.json({ error: '配置已保存，但测试消息发送失败: ' + (result.reason || 'unknown'), enabled: false }, 500);
  }
  return c.json({ success: true, message: 'Telegram配置已更新并发送测试消息', enabled: true });
});

app.post('/api/telegram/clear', requireAuth, async (c) => {
  await cfgDel(c.env, 'tg_chat_id');
  await cfgDel(c.env, 'tg_bot_token');
  return c.json({ success: true, message: 'Telegram配置已清除', enabled: false });
});

app.post('/api/telegram/enable', requireAuth, async (c) => {
  await cfgSet(c.env, 'tg_push_enabled', true);
  return c.json({ success: true, message: 'Telegram推送已启用', pushEnabled: true });
});

app.post('/api/telegram/disable', requireAuth, async (c) => {
  await cfgSet(c.env, 'tg_push_enabled', false);
  return c.json({ success: true, message: 'Telegram推送已暂停', pushEnabled: false });
});

/* ------------------------------------------------------------------ *
 * tick（cron-job.org / 手动触发）
 * ------------------------------------------------------------------ */

async function handleTick(c) {
  const token = c.req.header('x-tick-token') || c.req.query('token') || '';
  const expected = c.env.TICK_TOKEN;

  // fail closed：没配 TICK_TOKEN 就拒绝
  if (!expected || !(await safeEqual(token, expected))) {
    return c.text('forbidden', 403);
  }

  const now = Date.now();
  try {
    const last = (await cfgGet(c.env, 'last_tick', 0)) || 0;
    if (now - last < TICK_MIN_GAP_MS) {
      return c.json({ ok: true, skipped: 'too-soon', at: hkString(now) });
    }
    await cfgSet(c.env, 'last_tick', now);

    const claimed = await claimDue(c.env, now);

    // 真正抓取放到响应之后，保证 tick 秒回
    c.executionCtx.waitUntil(
      executeVisits(c.env, claimed).catch((e) => console.error('visits failed', e?.message)),
    );
    c.executionCtx.waitUntil(maybeCleanupLogs(c.env, now).catch(() => {}));

    return c.json({ ok: true, due: claimed.length, at: hkString(now) });
  } catch (e) {
    // 关键：永远不要返回 5xx，否则 cron-job.org 连续失败 25 次会停用 job
    console.error('tick error', e?.message, e?.stack);
    return c.json({ ok: true, error: 'logged', at: hkString(now) });
  }
}

app.get('/api/tick', handleTick);
app.post('/api/tick', handleTick);

app.get('/api/health', (c) => c.json({ ok: true, at: hkString() }));

/* ------------------------------------------------------------------ *
 * 静态资源兜底
 * ------------------------------------------------------------------ */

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
    const now = Date.now();
    ctx.waitUntil(
      (async () => {
        const claimed = await claimDue(env, now);
        if (claimed.length) await executeVisits(env, claimed);
        await maybeCleanupLogs(env, now);
      })().catch((e) => console.error('scheduled failed', e?.message)),
    );
  },
};

// 仅供本地单测使用（不影响 Worker 行为）
export const __testing = {
  withinSchedule,
  nextSixAm,
  normalizeType,
  INTERVAL_MS,
  MODE_LABELS,
  hkString,
  hkHour,
};
