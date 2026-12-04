/**
 * 端到端测试：wrangler dev（真实 workerd + D1）+ 假 cron-job.org + 假靶站
 *
 *   node test/integration.mjs
 *
 * 验证：登录鉴权 → 新建监控（真实调用 cron-job.org API 建 job）→ /api/hit 抓取 →
 *       D1 落库 → 状态页统计 → 编辑/暂停/删除同步到远端 → 同步检查
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { rmSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const ROOT = path.resolve(import.meta.dirname, '..');
const WORKER_PORT = 8791;
const CRON_PORT = 8792;
const TARGET_PORT = 8793;
const TG_PORT = 8794;
const TURNSTILE_PORT = 8795;
const BASE = `http://127.0.0.1:${WORKER_PORT}`;
const TG_BASE = `http://127.0.0.1:${TG_PORT}`;
const STATE = mkdtempSync(path.join(tmpdir(), 'aas-state-'));

let pass = 0;
let failed = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 和 worker 里 hitKeyFor 一致的派生方式，用来模拟「轮换前的旧 key」 */
const b64url = (buf) =>
  Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const hitKey = (secret, id) => b64url(crypto.createHmac('sha256', secret).update(`hit.${id}`).digest()).slice(0, 24);

async function waitFor(fn, timeout = 25000, interval = 300) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('等待超时');
    await sleep(interval);
  }
}
const t = async (name, fn) => {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}\n      ${e.message.split('\n').slice(0, 4).join('\n      ')}`);
  }
};

/* ---------------- 假 cron-job.org ---------------- */

const cronState = { jobs: new Map(), nextId: 100, requests: [], apiCalls: 0, failPut: 0 };

const cronServer = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${CRON_PORT}`);
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const json = () => {
      try {
        return JSON.parse(body || '{}');
      } catch {
        return {};
      }
    };
    const send = (code, obj, headers = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(obj));
    };

    if (url.pathname === '/__requests') {
      return send(200, { requests: cronState.requests, apiCalls: cronState.apiCalls });
    }
    if (url.pathname === '/__failput') {
      cronState.failPut = Number(url.searchParams.get('n') || 1);
      return send(200, { ok: true });
    }
    if (url.pathname === '/__reset') {
      cronState.requests = [];
      cronState.apiCalls = 0;
      return send(200, { ok: true });
    }

    cronState.apiCalls++;
    cronState.requests.push({ method: req.method, path: url.pathname, body: json(), auth: req.headers.authorization });

    if (req.headers.authorization !== 'Bearer test-key') return send(401, { error: 'unauthorized' });

    const m = /^\/jobs\/(\d+)$/.exec(url.pathname);
    if (req.method === 'PUT' && url.pathname === '/jobs') {
      if (cronState.failPut > 0) {
        cronState.failPut--;
        return send(429, { error: 'rate limit exceeded' }, { 'Retry-After': '1' });
      }
      const id = cronState.nextId++;
      cronState.jobs.set(id, { jobId: id, ...json().job });
      return send(200, { jobId: id });
    }
    if (req.method === 'GET' && url.pathname === '/jobs') {
      return send(200, { jobs: [...cronState.jobs.values()] });
    }
    if (m && req.method === 'PATCH') {
      const id = Number(m[1]);
      const job = cronState.jobs.get(id);
      if (!job) return send(404, { error: 'not found' });
      cronState.jobs.set(id, { ...job, ...json().job });
      return send(200, { ok: true });
    }
    if (m && req.method === 'DELETE') {
      const id = Number(m[1]);
      if (!cronState.jobs.has(id)) return send(404, { error: 'not found' });
      cronState.jobs.delete(id);
      return send(200, { ok: true });
    }
    return send(404, { error: 'no route' });
  });
});

/* ---------------- 假 Telegram ---------------- */

const tgState = { messages: [], fail: 0 };

const tgServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.url === '/__messages') return send(200, { messages: tgState.messages });
    // 让接下来 n 次 sendMessage 返回 500，用来验证补发
    if (req.url.startsWith('/__fail')) {
      const n = Number(new URL(req.url, 'http://x').searchParams.get('n') || 1);
      tgState.fail = Number.isFinite(n) ? n : 1;
      return send(200, { ok: true, fail: tgState.fail });
    }
    if (req.url === '/__reset') {
      tgState.messages = [];
      tgState.fail = 0;
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && /^\/bot[^/]+\/sendMessage$/.test(req.url)) {
      if (tgState.fail > 0) {
        tgState.fail -= 1;
        return send(500, { ok: false, description: 'mock failure' });
      }
      let j = {};
      try {
        j = JSON.parse(body || '{}');
      } catch {
        /* ignore */
      }
      tgState.messages.push(j);
      return send(200, { ok: true, result: { message_id: tgState.messages.length } });
    }
    send(404, { ok: false, description: 'no route' });
  });
});

/* ---------------- 假 Turnstile ---------------- */

const turnstileState = { calls: 0 };

const turnstileServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.url === '/__reset') {
      turnstileState.calls = 0;
      return send(200, { ok: true });
    }
    let j = {};
    try {
      j = JSON.parse(body || '{}');
    } catch {
      /* ignore */
    }
    turnstileState.calls++;
    send(200, { success: j.response === 'good-token' });
  });
});

/* ---------------- 假靶站 ---------------- */

let flakyCount = 0;
const targetMode = { fail: false };
const targetServer = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${TARGET_PORT}`);
  // 可切换状态的靶点：/__mode?fail=1 之后 /toggle 返回 500，用来测「故障→恢复」
  if (url.pathname === '/__mode') {
    targetMode.fail = url.searchParams.get('fail') === '1';
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end(targetMode.fail ? 'fail' : 'ok');
  }
  if (url.pathname === '/toggle') {
    res.writeHead(targetMode.fail ? 500 : 200, { 'Content-Type': 'text/plain' });
    return res.end(targetMode.fail ? 'down' : 'up');
  }
  if (url.pathname === '/method-only-post') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      return res.end('need post');
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('posted');
  }
  if (url.pathname === '/fail') {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    return res.end('boom');
  }
  if (url.pathname === '/kw') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<html><body>hello needle world</body></html>');
  }
  if (url.pathname === '/slow') {
    return setTimeout(() => {
      res.writeHead(200);
      res.end('slow ok');
    }, 200);
  }
  if (url.pathname === '/flaky') {
    flakyCount++;
    const bad = flakyCount % 3 === 0;
    res.writeHead(bad ? 503 : 200, { 'Content-Type': 'text/plain' });
    return res.end(bad ? 'down' : 'up');
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('ok');
});

/** 在 worker 启动前把 1.x 的 urls 表灌进本地 D1（模拟升级场景） */
async function seedLegacyTables() {
  const sql = `
CREATE TABLE IF NOT EXISTS urls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT '24h_2m',
  active INTEGER NOT NULL DEFAULT 1,
  last_run INTEGER DEFAULT 0,
  next_run INTEGER DEFAULT 0,
  last_alert INTEGER DEFAULT 0,
  created_at INTEGER DEFAULT 0
);
INSERT INTO urls (url, name, type, active) VALUES
  ('http://127.0.0.1:${TARGET_PORT}/legacy-a', '旧-主页',   '24h_5m',   1),
  ('http://127.0.0.1:${TARGET_PORT}/legacy-b', '旧-定时',   'scheduled', 1),
  ('http://127.0.0.1:${TARGET_PORT}/legacy-c', '旧-已停用', '24h_1h',   0);
`;
  const file = path.join(STATE, 'legacy.sql');
  writeFileSync(file, sql);
  await new Promise((resolve, reject) => {
    const p = spawn(
      path.join(ROOT, 'node_modules/.bin/wrangler'),
      ['d1', 'execute', 'cron', '--local', '--persist-to', STATE, '--file', file],
      { cwd: ROOT, env: { ...process.env, CI: 'true', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`灌旧表失败：${out.slice(-800)}`))));
  });
}

/** 直接对本地 D1 执行 SQL（必须先把 worker 停掉，避免两个连接抢同一个库） */
async function runSql(sql) {
  const file = path.join(STATE, 'adhoc.sql');
  writeFileSync(file, sql);
  await new Promise((resolve, reject) => {
    const p = spawn(
      path.join(ROOT, 'node_modules/.bin/wrangler'),
      ['d1', 'execute', 'cron', '--local', '--persist-to', STATE, '--file', file],
      { cwd: ROOT, env: { ...process.env, CI: 'true', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`执行 SQL 失败：${out.slice(-800)}`))));
  });
}

const listen = (server, port) =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

/* ---------------- Worker ---------------- */

let wrangler = null;

async function startWorker(extraVars = {}, flags = []) {
  const vars = {
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: 'test-pass-123',
    SESSION_SECRET: 's'.repeat(48),
    CRONJOB_API_KEY: 'test-key',
    CRON_API_BASE: `http://127.0.0.1:${CRON_PORT}`,
    TG_API_BASE: TG_BASE,
    ...extraVars,
  };
  const args = ['dev', '--port', String(WORKER_PORT), '--ip', '127.0.0.1', '--persist-to', STATE, ...flags];
  for (const [k, v] of Object.entries(vars)) args.push('--var', `${k}:${v}`);

  let lastLog = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    // detached：让 wrangler 和它拉起的 workerd 在同一个进程组里，收尾时能一起杀干净
    const proc = spawn(path.join(ROOT, 'node_modules/.bin/wrangler'), args, {
      cwd: ROOT,
      env: { ...process.env, CI: 'true', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    wrangler = proc;

    let log = '';
    proc.stdout.on('data', (d) => (log += d));
    proc.stderr.on('data', (d) => (log += d));

    for (let i = 0; i < 120; i++) {
      await sleep(500);
      try {
        const res = await fetch(`${BASE}/api/health`);
        if (res.ok) return;
      } catch {
        /* 还没起来 */
      }
      if (proc.exitCode !== null) break;
    }

    lastLog = log;
    await stopWorker();
    if (!/Address already in use|EADDRINUSE/.test(log) || attempt === 1) break;
    await sleep(1500); // 端口还没释放，等一下再来一次
  }
  throw new Error(`wrangler dev 启动失败：\n${lastLog.slice(-3000)}`);
}

/** 停掉 worker（连它拉起的 workerd 一起）并等端口真正释放 */
async function stopWorker() {
  const proc = wrangler;
  if (!proc) return;
  wrangler = null;

  const exited = new Promise((r) => proc.once('exit', r));
  try {
    process.kill(-proc.pid, 'SIGTERM');
  } catch {
    proc.kill('SIGTERM');
  }
  const hard = setTimeout(() => {
    try {
      process.kill(-proc.pid, 'SIGKILL');
    } catch {
      proc.kill('SIGKILL');
    }
  }, 6000);
  await Promise.race([exited, sleep(9000)]);
  clearTimeout(hard);

  for (let i = 0; i < 40; i++) {
    await sleep(250);
    try {
      await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(300) });
    } catch {
      return;
    }
  }
}

/** 触发一次 Worker 的 scheduled（需要 --test-scheduled） */
async function scheduledTick(cron = '* * * * *') {
  const res = await fetch(`${BASE}/__scheduled?cron=${encodeURIComponent(cron)}`);
  assert.equal(res.status, 200, 'scheduled 触发失败');
  await sleep(400);
}

/* ---------------- HTTP 小工具 ---------------- */

let cookie = '';

async function call(pathname, { method = 'GET', body, useCookie = true, headers = {} } = {}) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(useCookie && cookie ? { Cookie: cookie } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* html */
  }
  return { status: res.status, json, text, headers: res.headers };
}

const cronRequests = async () => (await fetch(`http://127.0.0.1:${CRON_PORT}/__requests`)).json();

/* ---------------- 跑测试 ---------------- */

async function main() {
  await listen(cronServer, CRON_PORT);
  await listen(targetServer, TARGET_PORT);
  await listen(tgServer, TG_PORT);
  await listen(turnstileServer, TURNSTILE_PORT);
  await seedLegacyTables();
  console.log('wrangler dev 启动中…');
  await startWorker({}, ['--test-scheduled']);
  console.log(`wrangler dev 就绪 ${BASE}\n`);

  console.log('静态资源与鉴权');

  await t('GET / 返回 HTML 状态页', async () => {
    const r = await call('/', { useCookie: false });
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('站点监控'), r.text.slice(0, 120));
  });

  await t('GET /api/status 公开可访问且为空', async () => {
    const r = await call('/api/status', { useCookie: false });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.monitors, []);
    assert.equal(r.json.summary.total, 0);
  });

  await t('未登录访问 /api/monitors 返回 401', async () => {
    const r = await call('/api/monitors', { useCookie: false });
    assert.equal(r.status, 401);
  });

  await t('错误密码返回 401', async () => {
    const r = await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'nope' }, useCookie: false });
    assert.equal(r.status, 401);
  });

  await t('正确密码返回 200 并下发会话 cookie', async () => {
    const r = await call('/api/login', {
      method: 'POST',
      body: { username: 'admin', password: 'test-pass-123' },
      useCookie: false,
    });
    assert.equal(r.status, 200);
    const sc = r.headers.get('set-cookie') || '';
    assert.ok(sc.includes('aas_session='), sc);
    cookie = sc.split(';')[0];
  });

  await t('登录后可读 /api/monitors', async () => {
    const r = await call('/api/monitors');
    assert.equal(r.status, 200);
    assert.equal(r.json.monitors.length, 0);
    assert.equal(r.json.cronApi, true);
  });

  console.log('\n新建监控 + cron-job.org 同步');

  let id1;
  let hitKey1;

  await t('非法 cron 被拒绝', async () => {
    const r = await call('/api/monitors', {
      method: 'POST',
      body: { name: 'x', url: `http://127.0.0.1:${TARGET_PORT}/ok`, cron: '99 * * * *' },
    });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /分钟/);
  });

  await t('非 http(s) URL 被拒绝', async () => {
    const r = await call('/api/monitors', { method: 'POST', body: { name: 'x', url: 'ftp://a.b', cron: '* * * * *' } });
    assert.equal(r.status, 400);
  });

  await t('创建监控 → 自动在 cron-job.org 建 job', async () => {
    const r = await call('/api/monitors', {
      method: 'POST',
      body: {
        name: '靶站主页',
        url: `http://127.0.0.1:${TARGET_PORT}/ok`,
        cron: '*/5 * * * *',
        timezone: 'Asia/Shanghai',
        timeout: 10,
      },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.success, true);
    assert.ok(r.json.jobId, 'jobId 为空');
    id1 = r.json.id;
    assert.equal(r.json.warning, null);

    const { requests } = await cronRequests();
    const create = requests.find((q) => q.method === 'PUT' && q.path === '/jobs');
    assert.ok(create, '没有向 cron-job.org 发 PUT /jobs');
    assert.equal(create.auth, 'Bearer test-key');
    assert.match(create.body.job.url, new RegExp(`/api/hit\\?id=${id1}&k=[\\w-]{10,}`));
    assert.ok(create.body.job.url.startsWith(`http://127.0.0.1:${WORKER_PORT}`), create.body.job.url);
    assert.deepEqual(create.body.job.schedule.minutes, [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]);
    assert.equal(create.body.job.schedule.timezone, 'Asia/Shanghai');
    assert.equal(create.body.job.enabled, true);
    assert.equal(create.body.job.notification.onFailure, false);
    assert.ok(!JSON.stringify(create.body.job).includes('/ok'), 'job 里不该出现目标站路径');
    hitKey1 = /k=([\w-]+)/.exec(create.body.job.url)[1];
  });

  await t('列表返回 hitKey 与可读计划', async () => {
    const r = await call('/api/monitors');
    const m = r.json.monitors.find((x) => x.id === id1);
    assert.ok(m);
    assert.equal(m.hitKey, hitKey1);
    assert.equal(m.cron, '*/5 * * * *');
    assert.match(m.cronText, /5 分钟/);
    assert.ok(m.jobId);
  });

  console.log('\n/api/hit 抓取与落库');

  await t('错误 key 返回 200 + ok:false（不触发远端停用 job）', async () => {
    const r = await call(`/api/hit?id=${id1}&k=wrong-key-value`, { useCookie: false });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.error, undefined, '错误细节只进日志，不回给调用方');
  });

  await t('不存在的 id 也不会返回 4xx', async () => {
    const r = await call('/api/hit?id=9999&k=whatever', { useCookie: false });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.error, undefined, '错误细节只进日志，不回给调用方');
  });

  await t('正确 key → 抓到 200 并返回 ok', async () => {
    const r = await call(`/api/hit?id=${id1}&k=${hitKey1}`, { useCookie: false });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.status, 200);
    assert.ok(r.json.duration >= 0);
  });

  let id2;
  let hitKey2;

  await t('创建故障监控（目标 500）', async () => {
    const r = await call('/api/monitors', {
      method: 'POST',
      body: { name: '故障站', url: `http://127.0.0.1:${TARGET_PORT}/fail`, cron: '*/10 * * * *', alert: false },
    });
    assert.equal(r.status, 200);
    id2 = r.json.id;
    const list = await call('/api/monitors');
    hitKey2 = list.json.monitors.find((x) => x.id === id2).hitKey;
  });

  await t('500 被记为失败', async () => {
    const r = await call(`/api/hit?id=${id2}&k=${hitKey2}`, { useCookie: false });
    assert.equal(r.json.ok, false);
    assert.equal(r.json.status, 500);
  });

  await t('状态页统计：1 正常 1 故障', async () => {
    const r = await call('/api/status', { useCookie: false });
    const up = r.json.monitors.find((m) => m.id === id1);
    const down = r.json.monitors.find((m) => m.id === id2);
    assert.equal(up.rate, 100);
    assert.equal(up.rateTotal, 1);
    assert.equal(up.last.ok, true);
    assert.equal(down.rate, 0);
    assert.equal(down.last.ok, false);
    assert.equal(r.json.summary.up, 1);
    assert.equal(r.json.summary.down, 1);
    // 心跳条 = 最近 N 次检查（一次一个灯），这里 id1 只命中过 1 次
    assert.equal(up.heartbeat.length, 1);
    const last = up.heartbeat[up.heartbeat.length - 1];
    assert.equal(last.ok, true);
    assert.ok(last.duration >= 0);
  });

  await t('检查明细可按时间倒序读取', async () => {
    const r = await call(`/api/monitors/${id1}/checks?limit=10`);
    assert.equal(r.status, 200);
    assert.equal(r.json.checks.length, 1);
    assert.equal(r.json.checks[0].ok, true);
    assert.equal(r.json.checks[0].source, 'cron-job.org');
  });

  console.log('\nuptime 计算（混合成功/失败）');

  await t('3 次检查中 2 次成功 → 66.67%', async () => {
    const r = await call('/api/monitors', {
      method: 'POST',
      body: { name: '抖动站', url: `http://127.0.0.1:${TARGET_PORT}/flaky`, cron: '*/5 * * * *', alert: false },
    });
    const id = r.json.id;
    const list = await call('/api/monitors');
    const key = list.json.monitors.find((x) => x.id === id).hitKey;

    for (let i = 0; i < 3; i++) await call(`/api/hit?id=${id}&k=${key}`, { useCookie: false });

    const st = await call('/api/status', { useCookie: false });
    const m = st.json.monitors.find((x) => x.id === id);
    // 卡片上的成功率 = 心跳条这批检查的成功占比
    assert.equal(m.rate, 66.67);
    assert.equal(m.rateOk, 2);
    assert.equal(m.rateTotal, 3);
    assert.equal(typeof m.rateMs, 'number');
    assert.equal(m.last.ok, false);
  });

  await t('成功率只按最近 40 次算（多出的不进入分母）', async () => {
    const r = await call('/api/monitors', {
      method: 'POST',
      body: { name: '满格站', url: `http://127.0.0.1:${TARGET_PORT}/ok`, cron: '*/5 * * * *', trigger: 'cf', alert: false },
    });
    const id = r.json.id;
    const list = await call('/api/monitors');
    const key = list.json.monitors.find((x) => x.id === id).hitKey;
    for (let i = 0; i < 41; i++) await call(`/api/hit?id=${id}&k=${key}`, { useCookie: false });

    const st = await call('/api/status', { useCookie: false });
    const m = st.json.monitors.find((x) => x.id === id);
    assert.equal(m.heartbeat.length, 40, '心跳条最多 40 个灯');
    assert.equal(m.rateTotal, 40, '成功率分母固定为最近 40 次');
    assert.equal(m.rate, 100);
    // P1：三档窗口统计已整组删除，接口里不能再出现这三个字段
    for (const k of ['uptime', 'avgMs', 'total']) {
      assert.equal(m[k], undefined, `不该再返回 ${k}`);
    }
  });

  await t('关键字监控：命中成功 / 未命中失败', async () => {
    const okM = await call('/api/monitors', {
      method: 'POST',
      body: { name: '关键字-有', url: `http://127.0.0.1:${TARGET_PORT}/kw`, cron: '*/5 * * * *', keyword: 'needle', alert: false },
    });
    const badM = await call('/api/monitors', {
      method: 'POST',
      body: { name: '关键字-无', url: `http://127.0.0.1:${TARGET_PORT}/kw`, cron: '*/5 * * * *', keyword: 'missing-xyz', alert: false },
    });
    const list = (await call('/api/monitors')).json.monitors;
    const k1 = list.find((x) => x.id === okM.json.id).hitKey;
    const k2 = list.find((x) => x.id === badM.json.id).hitKey;

    assert.equal((await call(`/api/hit?id=${okM.json.id}&k=${k1}`, { useCookie: false })).json.ok, true);
    const bad = await call(`/api/hit?id=${badM.json.id}&k=${k2}`, { useCookie: false });
    assert.equal(bad.json.ok, false);

    const checks = await call(`/api/monitors/${badM.json.id}/checks?limit=1`);
    assert.match(checks.json.checks[0].error, /关键字/);
  });

  await t('期望状态码规则生效（只接受 3xx）', async () => {
    const r = await call('/api/monitors', {
      method: 'POST',
      body: { name: '期望3xx', url: `http://127.0.0.1:${TARGET_PORT}/ok`, cron: '*/5 * * * *', expectStatus: '3xx', alert: false },
    });
    const list = (await call('/api/monitors')).json.monitors;
    const key = list.find((x) => x.id === r.json.id).hitKey;
    const hit = await call(`/api/hit?id=${r.json.id}&k=${key}`, { useCookie: false });
    assert.equal(hit.json.ok, false);
  });

  console.log('\n编辑 / 暂停 / 删除 与远端同步');

  await t('编辑 cron → PATCH 到 cron-job.org', async () => {
    await fetch(`http://127.0.0.1:${CRON_PORT}/__reset`);
    const r = await call(`/api/monitors/${id1}`, {
      method: 'PUT',
      body: {
        name: '靶站主页（改）',
        url: `http://127.0.0.1:${TARGET_PORT}/slow`,
        cron: '0 * * * *',
        timeout: 20,
      },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.warning, null);

    const { requests } = await cronRequests();
    const patch = requests.find((q) => q.method === 'PATCH');
    assert.ok(patch, '没有发 PATCH');
    assert.deepEqual(patch.body.job.schedule.minutes, [0]);
    assert.equal(patch.body.job.requestTimeout, 25);
    assert.ok(patch.body.job.title.includes('改'));
  });

  await t('暂停 → 远端 enabled=false', async () => {
    await fetch(`http://127.0.0.1:${CRON_PORT}/__reset`);
    const r = await call(`/api/monitors/${id1}/toggle`, { method: 'POST' });
    assert.equal(r.json.enabled, false);
    const { requests } = await cronRequests();
    assert.equal(requests.find((q) => q.method === 'PATCH').body.job.enabled, false);
  });

  await t('暂停后 /api/hit 直接跳过，不再抓取', async () => {
    const r = await call(`/api/hit?id=${id1}&k=${hitKey1}`, { useCookie: false });
    assert.equal(r.json.skipped, 'disabled');
    const checks = await call(`/api/monitors/${id1}/checks?limit=50`);
    assert.equal(checks.json.checks.length, 1, '暂停后不该新增检查记录');
  });

  await t('恢复启用 → 远端 enabled=true', async () => {
    await fetch(`http://127.0.0.1:${CRON_PORT}/__reset`);
    await call(`/api/monitors/${id1}/toggle`, { method: 'POST' });
    const { requests } = await cronRequests();
    assert.equal(requests.find((q) => q.method === 'PATCH').body.job.enabled, true);
  });

  await t('手动测试接口写入 manual 记录', async () => {
    const r = await call(`/api/monitors/${id1}/test`, { method: 'POST' });
    assert.equal(r.json.result.ok, true);
    assert.ok(r.json.result.duration >= 200, `耗时 ${r.json.result.duration}ms 应 >=200`);
    const checks = await call(`/api/monitors/${id1}/checks?limit=1`);
    assert.equal(checks.json.checks[0].source, 'manual');
  });

  await t('同步检查：远端一致时无异常', async () => {
    const r = await call('/api/cron/sync', { method: 'POST' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.report.missing.length, 0);
    assert.equal(r.json.report.disabled.length, 0);
  });

  await t('删除 → 远端 DELETE + 本地记录清空', async () => {
    await fetch(`http://127.0.0.1:${CRON_PORT}/__reset`);
    const r = await call(`/api/monitors/${id1}`, { method: 'DELETE' });
    assert.equal(r.json.success, true);
    const { requests } = await cronRequests();
    assert.ok(requests.some((q) => q.method === 'DELETE'), '没有发 DELETE');
    const list = await call('/api/monitors');
    assert.ok(!list.json.monitors.some((m) => m.id === id1));
  });

  await t('删除不存在的监控返回 404', async () => {
    const r = await call('/api/monitors/999999', { method: 'DELETE' });
    assert.equal(r.status, 404);
  });

  console.log('\n拖拽排序 + 批量删除');

  const sortIds = [];

  await t('新建 3 个 CF 监控，默认排在最后', async () => {
    for (const n of ['A', 'B', 'C']) {
      const r = await call('/api/monitors', {
        method: 'POST',
        body: { name: `排序-${n}`, url: `http://127.0.0.1:${TARGET_PORT}/ok`, cron: '*/5 * * * *', trigger: 'cf' },
      });
      assert.equal(r.status, 200, r.text);
      sortIds.push(r.json.id);
    }
    const list = (await call('/api/monitors')).json.monitors;
    const tail = list.slice(-3).map((m) => m.id);
    assert.deepEqual(tail, sortIds);
  });

  let reorderedIds = [];

  await t('reorder 反转顺序并持久化', async () => {
    // reorder 要求提交完整列表，这里只把这 3 个在整体顺序里反转
    const all = (await call('/api/monitors')).json.monitors.map((m) => m.id);
    const start = all.indexOf(sortIds[0]);
    assert.ok(start >= 0);
    const rev = [...sortIds].reverse();
    all.splice(start, 3, ...rev);
    reorderedIds = all;

    const r = await call('/api/monitors/reorder', { method: 'POST', body: { ids: all } });
    assert.equal(r.status, 200, r.text);
    const list = (await call('/api/monitors')).json.monitors;
    assert.deepEqual(list.map((m) => m.id), all);
  });

  await t('状态页也按自定义顺序返回', async () => {
    const r = await call('/api/status', { useCookie: false });
    const ids = r.json.monitors.map((m) => m.id).filter((id) => sortIds.includes(id));
    assert.deepEqual(ids, [...sortIds].reverse());
    // 整体顺序里这 3 个的位置也和 /api/monitors 一致
    assert.deepEqual(ids, reorderedIds.filter((id) => sortIds.includes(id)));
  });

  await t('reorder 拒绝不完整的顺序表', async () => {
    const r1 = await call('/api/monitors/reorder', { method: 'POST', body: { ids: [sortIds[0]] } });
    assert.equal(r1.status, 409);
    const r2 = await call('/api/monitors/reorder', { method: 'POST', body: { ids: [] } });
    assert.equal(r2.status, 400);
    const r3 = await call('/api/monitors/reorder', { method: 'POST', body: { ids: [sortIds[0], sortIds[0]] } });
    assert.equal(r3.status, 400);
  });

  await t('批量删除选中项（CF 项不碰远端）', async () => {
    const before = (await call('/api/monitors')).json.monitors.length;
    const r = await call('/api/monitors/batch-delete', {
      method: 'POST',
      body: { ids: sortIds.slice(0, 2) },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.deleted, 2);
    assert.equal(r.json.warnings.length, 0);

    const after = (await call('/api/monitors')).json.monitors;
    assert.equal(after.length, before - 2);
    assert.ok(!after.some((m) => sortIds.slice(0, 2).includes(m.id)));
    assert.ok(after.some((m) => m.id === sortIds[2]));
  });

  await t('批量删除空 ids 返回 400', async () => {
    const r = await call('/api/monitors/batch-delete', { method: 'POST', body: { ids: [] } });
    assert.equal(r.status, 400);
  });

  console.log('\n1.x 数据迁移');

  await t('迁移预览：识别 3 条旧记录', async () => {
    const r = await call('/api/migrate/legacy');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.available, true);
    assert.equal(r.json.total, 3);
    assert.equal(r.json.pending, 3);
    const scheduled = r.json.preview.find((x) => x.legacyType === 'scheduled');
    assert.equal(scheduled.cron, '*/2 0,6-23 * * *');
  });

  await t('执行迁移：3 条全部导入并建好任务', async () => {
    await fetch(`http://127.0.0.1:${CRON_PORT}/__reset`);
    const r = await call('/api/migrate/legacy', { method: 'POST' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.imported, 3, JSON.stringify(r.json));
    assert.equal(r.json.skipped, 0);
    assert.equal(r.json.jobs, 3);

    const { requests } = await cronRequests();
    assert.equal(requests.filter((q) => q.method === 'PUT' && q.path === '/jobs').length, 3);
  });

  await t('迁移后的监控项属性正确（含暂停态）', async () => {
    const list = (await call('/api/monitors')).json.monitors;
    const home = list.find((m) => m.name === '旧-主页');
    const sched = list.find((m) => m.name === '旧-定时');
    const paused = list.find((m) => m.name === '旧-已停用');
    assert.equal(home.cron, '*/5 * * * *');
    assert.equal(home.enabled, true);
    assert.ok(home.jobId);
    assert.equal(sched.cron, '*/2 0,6-23 * * *');
    assert.equal(paused.cron, '0 * * * *');
    assert.equal(paused.enabled, false);
  });

  await t('重复迁移是幂等的（全部跳过）', async () => {
    const r = await call('/api/migrate/legacy', { method: 'POST' });
    assert.equal(r.json.imported, 0);
    assert.equal(r.json.skipped, 3);
    const preview = await call('/api/migrate/legacy');
    assert.equal(preview.json.pending, 0);
  });

  await t('撞上 429 限速会自动等待重试', async () => {
    await fetch(`http://127.0.0.1:${CRON_PORT}/__failput?n=1`);
    const r = await call('/api/monitors', {
      method: 'POST',
      body: { name: '重试站', url: `http://127.0.0.1:${TARGET_PORT}/retry`, cron: '*/5 * * * *' },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.warning, null, '应该重试成功而不是报错');
    assert.ok(r.json.jobId, '重试后仍应拿到 jobId');
  });

  console.log('\n触发方式 / 路径路由 / 设置');

  await t('GET /login 与 /admin 返回同一个 SPA', async () => {
    for (const path of ['/login', '/admin']) {
      const r = await call(path, { useCookie: false });
      assert.equal(r.status, 200, path);
      assert.ok(r.text.includes('站点监控'), path);
    }
  });

  await t('登录页用户名框不再预填 admin（B7）', async () => {
    const r = await call('/app.js', { useCookie: false });
    assert.equal(r.status, 200);
    assert.ok(!/name="username"[^>]*value="admin"/.test(r.text), '用户名框不能预填 admin');
    assert.ok(r.text.includes('placeholder="请输入用户名"'), '应保留占位提示');
    assert.ok(r.text.includes('turnstile/v0/api.js'), '登录页要能按需加载 Turnstile');
    assert.ok(r.text.includes('turnstileToken'), '登录请求要能带上验证 token');
  });

  let cfId;
  await t('创建 CF 触发监控：不调用 cron-job.org', async () => {
    await fetch(`http://127.0.0.1:${CRON_PORT}/__reset`);
    const r = await call('/api/monitors', {
      method: 'POST',
      body: { name: 'CF 任务', url: `http://127.0.0.1:${TARGET_PORT}/cf`, cron: '* * * * *', trigger: 'cf' },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.trigger, 'cf');
    assert.equal(r.json.jobId, null);
    cfId = r.json.id;
    const reqs = await cronRequests();
    assert.equal(reqs.apiCalls, 0, 'CF 触发不该碰 cron-job.org');
  });

  await t('CF 任务切回 cron-job.org 会建远端 job', async () => {
    const r = await call(`/api/monitors/${cfId}`, {
      method: 'PUT',
      body: { name: 'CF 任务', url: `http://127.0.0.1:${TARGET_PORT}/cf`, cron: '*/5 * * * *', trigger: 'cronjob' },
    });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.json.jobId, '切回外部调度应建 job');
  });

  await t('状态页域名开关：关闭后不返回 url', async () => {
    let r = await call('/api/settings', { method: 'POST', body: { showUrl: false } });
    assert.equal(r.json.showUrl, false);
    let st = await call('/api/status', { useCookie: false });
    assert.equal(st.json.showUrl, false);
    assert.ok(st.json.monitors.every((m) => m.url === null), '关闭后不该返回 url');

    await call('/api/settings', { method: 'POST', body: { showUrl: true } });
    st = await call('/api/status', { useCookie: false });
    assert.ok(st.json.monitors.some((m) => m.url), '恢复后应返回 url');
  });

  await t('主页卡片：状态在左、指标在右、标题即链接（UI）', async () => {
    const r = await call('/app.js', { useCookie: false });
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('mon-stats'), '成功率和响应时间应合并到卡片头部');
    assert.ok(r.text.includes('mon-link'), '标题应可点击跳转');
    assert.ok(!r.text.includes('mon-host'), '不该把域名作为文本显示出来');
    assert.ok(!r.text.includes('class="mon-metrics"'), '不该再有 24h/7d/30d 三段指标');
    assert.ok(!r.text.includes('class="mon-url"'), '不该再有单独的域名行');
  });

  console.log('\nCF tick 超载顺延（B2）');

  const bulkIds = [];

  await t('25 个同 cron 的 CF 监控：不会被静默丢弃，两轮 tick 内全部执行', async () => {
    for (let i = 0; i < 25; i++) {
      const r = await call('/api/monitors', {
        method: 'POST',
        body: {
          name: `批量-${i + 1}`,
          url: `http://127.0.0.1:${TARGET_PORT}/bulk`,
          cron: '* * * * *',
          trigger: 'cf',
          alert: false,
        },
      });
      assert.equal(r.status, 200, r.text);
      bulkIds.push(r.json.id);
    }

    await scheduledTick();
    await scheduledTick();

    let done = 0;
    await waitFor(async () => {
      const list = (await call('/api/monitors')).json.monitors;
      done = bulkIds.filter((id) => list.find((m) => m.id === id)?.last).length;
      return done === bulkIds.length;
    });
    assert.equal(done, bulkIds.length, `只执行了 ${done}/25`);
  });

  await t('清理批量监控', async () => {
    const r = await call('/api/monitors/batch-delete', { method: 'POST', body: { ids: bulkIds } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.deleted, 25);
  });

  console.log('\nTelegram 设置');

  await t('未配置时测试接口返回 400', async () => {
    const r = await call('/api/settings/test-telegram', { method: 'POST' });
    assert.equal(r.status, 400, r.text);
  });

  await t('保存后只回掩码，不泄露明文 token', async () => {
    const r = await call('/api/settings', {
      method: 'POST',
      body: { tgChatId: '123456789', tgBotToken: '111222:AAAbbbCCCdddEEE' },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.telegram.chatId, '123456789');
    assert.equal(r.json.telegram.tokenSet, true);
    assert.ok(!r.text.includes('AAAbbbCCCdddEEE'), '响应里不能出现明文 token');

    const s = await call('/api/settings');
    assert.equal(s.json.telegram.configured, true);
    assert.ok(s.json.telegram.tokenHint.includes('…'));
  });

  await t('清除 token / chat id 后回到未配置', async () => {
    let r = await call('/api/settings', { method: 'POST', body: { clearToken: true } });
    assert.equal(r.json.telegram.tokenSet, false);

    r = await call('/api/settings', { method: 'POST', body: { tgChatId: '' } });
    assert.equal(r.json.telegram.configured, false);
  });

  console.log('\n推送开关 / 告警抑制（B1 / B3）');

  const tgMessages = async () => (await (await fetch(`${TG_BASE}/__messages`)).json()).messages;

  let b1Id;
  let b1Id2;

  await t('保存 tgPushEnabled:false 后设置读回 false（B1）', async () => {
    await fetch(`${TG_BASE}/__reset`);
    const r = await call('/api/settings', {
      method: 'POST',
      body: { tgChatId: '123456789', tgBotToken: '111222:AAAbbbCCCdddEEE', tgPushEnabled: false },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.telegram.pushEnabled, false, '响应里就该是布尔 false');

    const s = await call('/api/settings');
    assert.equal(s.json.telegram.pushEnabled, false, '刷新后仍是 false');
    assert.equal(s.json.telegram.configured, true);
  });

  await t('关闭推送后故障检查不调用 Telegram（B1）', async () => {
    await fetch(`http://127.0.0.1:${TARGET_PORT}/__mode?fail=1`);
    const r = await call('/api/monitors', {
      method: 'POST',
      body: { name: 'B1-故障', url: `http://127.0.0.1:${TARGET_PORT}/toggle`, cron: '* * * * *', trigger: 'cf' },
    });
    assert.equal(r.status, 200, r.text);
    b1Id = r.json.id;

    await scheduledTick();
    await waitFor(async () => {
      const c = await call(`/api/monitors/${b1Id}/checks?limit=1`);
      return c.json?.checks?.length > 0;
    });

    const msgs = await tgMessages();
    assert.equal(msgs.length, 0, `关闭推送后不该发消息：${JSON.stringify(msgs)}`);
    const c = await call(`/api/monitors/${b1Id}/checks?limit=1`);
    assert.equal(c.json.checks[0].ok, false, '故障本身要照常记录');
  });

  await t('重新开启推送后故障恢复发送（B1）', async () => {
    const r = await call('/api/settings', { method: 'POST', body: { tgPushEnabled: true } });
    assert.equal(r.json.telegram.pushEnabled, true);

    const created = await call('/api/monitors', {
      method: 'POST',
      body: { name: 'B1-故障2', url: `http://127.0.0.1:${TARGET_PORT}/toggle`, cron: '* * * * *', trigger: 'cf' },
    });
    b1Id2 = created.json.id;

    await scheduledTick();
    await waitFor(async () => (await tgMessages()).length >= 1);
    const msgs = await tgMessages();
    assert.ok(msgs.some((m) => String(m.text || '').includes('监控异常')), JSON.stringify(msgs));
  });

  await t('删除 B1 用例监控', async () => {
    const r = await call('/api/monitors/batch-delete', { method: 'POST', body: { ids: [b1Id, b1Id2] } });
    assert.equal(r.status, 200, r.text);
  });

  await t('alert=false 的监控故障与恢复都不发消息（B3）', async () => {
    await fetch(`${TG_BASE}/__reset`);
    await fetch(`http://127.0.0.1:${TARGET_PORT}/__mode?fail=1`);

    const off = await call('/api/monitors', {
      method: 'POST',
      body: {
        name: 'B3-静默',
        url: `http://127.0.0.1:${TARGET_PORT}/toggle`,
        cron: '* * * * *',
        trigger: 'cf',
        alert: false,
      },
    });
    const on = await call('/api/monitors', {
      method: 'POST',
      body: { name: 'B3-告警', url: `http://127.0.0.1:${TARGET_PORT}/toggle`, cron: '* * * * *', trigger: 'cf' },
    });
    assert.equal(off.status, 200, off.text);
    assert.equal(on.status, 200, on.text);

    await scheduledTick();
    await waitFor(async () => (await tgMessages()).length >= 1);
    let msgs = await tgMessages();
    assert.equal(msgs.length, 1, `只有开了告警的那条该发：${JSON.stringify(msgs)}`);
    assert.ok(String(msgs[0].text).includes('B3-告警'), JSON.stringify(msgs[0]));

    // 恢复：alert=false 的仍然一条都不发
    await fetch(`http://127.0.0.1:${TARGET_PORT}/__mode?fail=0`);
    await scheduledTick();
    await waitFor(async () => (await tgMessages()).length >= 2);
    msgs = await tgMessages();
    assert.equal(msgs.length, 2, `恢复消息只该有一条：${JSON.stringify(msgs)}`);
    assert.ok(String(msgs[1].text).includes('已恢复'), JSON.stringify(msgs[1]));
    assert.ok(!msgs.some((m) => String(m.text).includes('B3-静默')), '关掉告警的监控不该出现在任何通知里');

    await call('/api/monitors/batch-delete', { method: 'POST', body: { ids: [off.json.id, on.json.id] } });
  });

  await t('同一轮故障只推一条，恢复推一条，再故障再推一条（B4）', async () => {
    await fetch(`${TG_BASE}/__reset`);
    await fetch(`http://127.0.0.1:${TARGET_PORT}/__mode?fail=1`);

    const created = await call('/api/monitors', {
      method: 'POST',
      body: { name: 'B4-去重', url: `http://127.0.0.1:${TARGET_PORT}/toggle`, cron: '* * * * *', trigger: 'cf' },
    });
    assert.equal(created.status, 200, created.text);
    const id = created.json.id;

    await scheduledTick();
    await waitFor(async () => (await tgMessages()).length >= 1);

    // 故障持续：再跑两轮，不该再发
    await scheduledTick();
    await scheduledTick();
    await sleep(800);
    assert.equal((await tgMessages()).length, 1, `同一轮故障重复推送了：${JSON.stringify(await tgMessages())}`);

    // 恢复：一条
    await fetch(`http://127.0.0.1:${TARGET_PORT}/__mode?fail=0`);
    await scheduledTick();
    await waitFor(async () => (await tgMessages()).length >= 2);
    assert.ok(String((await tgMessages())[1].text).includes('已恢复'), '恢复通知内容不对');

    // 再故障：又一条
    await fetch(`http://127.0.0.1:${TARGET_PORT}/__mode?fail=1`);
    await scheduledTick();
    await waitFor(async () => (await tgMessages()).length >= 3);
    await sleep(500);
    assert.equal((await tgMessages()).length, 3, `新一轮故障推多了：${JSON.stringify(await tgMessages())}`);

    await call('/api/monitors/batch-delete', { method: 'POST', body: { ids: [id] } });
  });

  await t('发送失败后由 cron tick 补发，不丢告警（B5）', async () => {
    await fetch(`${TG_BASE}/__reset`);
    await fetch(`http://127.0.0.1:${TARGET_PORT}/__mode?fail=1`);

    const created = await call('/api/monitors', {
      method: 'POST',
      body: { name: 'B5-补发', url: `http://127.0.0.1:${TARGET_PORT}/toggle`, cron: '* * * * *', trigger: 'cf' },
    });
    assert.equal(created.status, 200, created.text);
    const id = created.json.id;

    // 当次发送失败：不再在请求里 sleep 重试，直接留给下一个 tick 补发
    await fetch(`${TG_BASE}/__fail?n=1`);
    await scheduledTick();
    await waitFor(async () => {
      const list = (await call('/api/monitors')).json.monitors;
      return list.find((m) => m.id === id)?.last;
    });
    await sleep(1000);
    assert.equal((await tgMessages()).length, 0, '发送失败时不该被记成已发');

    // 下一分钟 tick 补发
    await scheduledTick();
    await waitFor(async () => (await tgMessages()).length >= 1);
    await sleep(500);
    assert.equal((await tgMessages()).length, 1, `补发次数不对：${JSON.stringify(await tgMessages())}`);

    await call('/api/monitors/batch-delete', { method: 'POST', body: { ids: [id] } });
  });

  console.log('\n双向同步');

  let syncId;
  await t('远端删除 job → 同步标记缺失', async () => {
    const created = await call('/api/monitors', {
      method: 'POST',
      body: { name: '同步站', url: `http://127.0.0.1:${TARGET_PORT}/sync`, cron: '*/5 * * * *' },
    });
    syncId = created.json.id;
    const jobId = created.json.jobId;
    assert.ok(jobId);

    // 模拟用户在 cron-job.org 后台把任务删了
    const res = await fetch(`http://127.0.0.1:${CRON_PORT}/jobs/${jobId}`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer test-key' },
    });
    assert.equal(res.status, 200);

    const r = await call('/api/cron/sync', { method: 'POST' });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.json.report.missing.some((x) => x.id === syncId), '应报告缺失');

    const list = await call('/api/monitors');
    assert.equal(list.json.monitors.find((m) => m.id === syncId).jobMissing, true);
  });

  await t('重建任务 → jobMissing 清除', async () => {
    const r = await call(`/api/monitors/${syncId}/rebuild`, { method: 'POST' });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.json.jobId);

    const list = await call('/api/monitors');
    const m = list.json.monitors.find((x) => x.id === syncId);
    assert.equal(m.jobMissing, false);
    assert.ok(m.jobId);
  });

  const makeExternalJob = async (path, title) => {
    const res = await fetch(`http://127.0.0.1:${CRON_PORT}/jobs`, {
      method: 'PUT',
      headers: { authorization: 'Bearer test-key', 'content-type': 'application/json' },
      body: JSON.stringify({
        job: {
          url: `http://127.0.0.1:${TARGET_PORT}${path}`,
          title,
          enabled: true,
          schedule: { timezone: 'Asia/Shanghai', minutes: [0], hours: [-1], mdays: [-1], months: [-1], wdays: [-1] },
        },
      }),
    });
    return (await res.json()).jobId;
  };

  await t('外部任务出现在同步报告，仅纳管不改远端 URL', async () => {
    const jobId = await makeExternalJob('/external', '外部任务');
    const target = `http://127.0.0.1:${TARGET_PORT}/external`;

    const sync = await call('/api/cron/sync', { method: 'POST' });
    assert.ok(sync.json.report.external.some((x) => x.jobId === jobId), '应识别为外部任务');

    const before = (await cronRequests()).requests.length;
    const imp = await call('/api/cron/import', { method: 'POST', body: { jobId } });
    assert.equal(imp.status, 200, imp.text);

    const list = await call('/api/monitors');
    const m = list.json.monitors.find((x) => x.id === imp.json.id);
    assert.equal(m.jobId, jobId);
    assert.equal(m.cron, '0 * * * *');
    assert.equal(m.trigger, 'external', '默认纳管应为直连模式');
    assert.equal(m.imported, true);

    // 关键回归：纳管不能动远端任务
    const reqs = (await cronRequests()).requests.slice(before);
    assert.equal(reqs.filter((q) => q.method === 'PATCH' || q.method === 'PUT').length, 0, '纳管不应改写远端任务');
    assert.equal(cronState.jobs.get(jobId).url, target, '远端 URL 应保持原样');
  });

  await t('接管导入才会把远端改成 /api/hit', async () => {
    const jobId = await makeExternalJob('/external2', '外部任务2');
    const imp = await call('/api/cron/import', { method: 'POST', body: { jobId, takeover: true } });
    assert.equal(imp.status, 200, imp.text);

    const list = await call('/api/monitors');
    const m = list.json.monitors.find((x) => x.id === imp.json.id);
    assert.equal(m.trigger, 'cronjob');

    const reqs = await cronRequests();
    const patched = reqs.requests.filter((q) => q.method === 'PATCH' && q.path === `/jobs/${jobId}`);
    assert.ok(patched.length > 0, '接管后应 PATCH 远端任务');
    const rewritten = String(patched.at(-1).body.job.url);
    assert.ok(rewritten.includes('/api/hit?id='));
    // 回归：回调地址必须带真 hitKey，否则 /api/hit 验签失败，接管等于白接
    assert.ok(!rewritten.includes('undefined'), `回调地址缺少 hitKey：${rewritten}`);
    const hit = await fetch(rewritten);
    assert.equal(hit.status, 200, '接管后的回调地址应当能验签通过');
    assert.equal((await hit.json()).ok, true);
    assert.equal(m.url, `http://127.0.0.1:${TARGET_PORT}/external2`, '原目标站要留在监控项里');
  });

  await t('改回直连：远端 URL 还原成目标站', async () => {
    const jobId = await makeExternalJob('/external3', '外部任务3');
    const imp = await call('/api/cron/import', { method: 'POST', body: { jobId, takeover: true } });
    const id = imp.json.id;

    const back = await call(`/api/monitors/${id}/direct`, { method: 'POST' });
    assert.equal(back.status, 200, back.text);
    assert.equal(cronState.jobs.get(jobId).url, `http://127.0.0.1:${TARGET_PORT}/external3`);

    const list = await call('/api/monitors');
    assert.equal(list.json.monitors.find((x) => x.id === id).trigger, 'external');
  });

  await t('拒绝把 /api/hit 回调任务当监控导入', async () => {
    const res = await fetch(`http://127.0.0.1:${CRON_PORT}/jobs`, {
      method: 'PUT',
      headers: { authorization: 'Bearer test-key', 'content-type': 'application/json' },
      body: JSON.stringify({ job: { url: 'https://example.workers.dev/api/hit?id=999&k=x', title: 'x', enabled: true, schedule: { timezone: 'UTC', minutes: [0], hours: [-1], mdays: [-1], months: [-1], wdays: [-1] } } }),
    });
    const { jobId } = await res.json();
    const imp = await call('/api/cron/import', { method: 'POST', body: { jobId } });
    assert.equal(imp.status, 400, imp.text);
  });

  await t('直连任务不上公开状态页', async () => {
    const st = await call('/api/status', { useCookie: false });
    const names = (st.json.monitors || []).map((m) => m.name);
    assert.ok(!names.includes('外部任务'), '直连任务不应出现在状态页');
  });

  await t('删除直连监控只解除纳管，不删远端任务', async () => {
    const jobId = await makeExternalJob('/external4', '外部任务4');
    const imp = await call('/api/cron/import', { method: 'POST', body: { jobId } });
    const id = imp.json.id;

    const del = await call(`/api/monitors/${id}`, { method: 'DELETE' });
    assert.equal(del.status, 200, del.text);
    assert.ok(del.json.note, '应提示远端任务保留');
    assert.ok(cronState.jobs.has(jobId), '远端任务不能被删掉');

    const list = await call('/api/monitors');
    assert.ok(!list.json.monitors.some((x) => x.id === id), '本地记录应删除');
  });

  await t('删除接管过的监控仍然删远端任务', async () => {
    const jobId = await makeExternalJob('/external5', '外部任务5');
    const imp = await call('/api/cron/import', { method: 'POST', body: { jobId, takeover: true } });
    const del = await call(`/api/monitors/${imp.json.id}`, { method: 'DELETE' });
    assert.equal(del.status, 200, del.text);
    assert.ok(!cronState.jobs.has(jobId), '接管后归属本站，应一并删除');
  });

  console.log('\n登出');

  await t('登出后 /api/monitors 返回 401', async () => {
    await call('/api/logout', { method: 'POST' });
    cookie = '';
    const r = await call('/api/monitors', { useCookie: false });
    assert.equal(r.status, 401);
  });

  /* ================================================================== *
   * 阶段二：换管理员用户名 + Turnstile + 密钥轮换
   * ================================================================== */

  console.log('\n阶段二：登录防护 / 密钥轮换（B5 / B6 / B7）');

  await stopWorker();
  await startWorker(
    {
      ADMIN_USERNAME: 'ops',
      SESSION_SECRET: 's'.repeat(48),
      SESSION_SECRET_NEXT: 'u'.repeat(48),
      TURNSTILE_SECRET: 'turnstile-secret',
      TURNSTILE_SITE_KEY: 'turnstile-site-key',
      TURNSTILE_VERIFY_URL: `http://127.0.0.1:${TURNSTILE_PORT}/siteverify`,
    },
    ['--test-scheduled'],
  );

  const login = (body, ip) =>
    call('/api/login', {
      method: 'POST',
      body,
      useCookie: false,
      headers: ip ? { 'cf-connecting-ip': ip } : {},
    });

  const keepCookie = (r) => {
    cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  };

  await t('改 ADMIN_USERNAME 后新用户名可登录，旧用户名失效（B7）', async () => {
    const bad = await login({ username: 'admin', password: 'test-pass-123' }, '203.0.113.1');
    assert.equal(bad.status, 401, '旧用户名应登录失败');
    const ok = await login({ username: 'ops', password: 'test-pass-123' }, '203.0.113.1');
    assert.equal(ok.status, 200, ok.text);
    keepCookie(ok);
    assert.equal((await call('/api/monitors')).status, 200);
  });

  await t('B5① 单 IP 连续失败被限，另一个来源不受牵连', async () => {
    const ipA = '203.0.113.10';
    for (let i = 0; i < 5; i++) {
      const r = await login({ username: 'ops', password: 'wrong' }, ipA);
      assert.equal(r.status, 401, `第 ${i + 1} 次应还是 401`);
    }
    const locked = await login({ username: 'ops', password: 'wrong' }, ipA);
    assert.equal(locked.status, 429, '第 6 次应被这个 IP 限住');

    const other = await login({ username: 'ops', password: 'test-pass-123' }, '203.0.113.11');
    assert.equal(other.status, 200, '管理员从别的来源登录不能被锁死');
    keepCookie(other);
  });

  await t('B5② 换 IP 不能重置全局挑战等级', async () => {
    for (const ip of ['203.0.113.20', '203.0.113.21']) {
      for (let i = 0; i < 5; i++) await login({ username: 'ops', password: 'wrong' }, ip);
    }
    const cfg = await call('/api/auth-config', { useCookie: false });
    assert.equal(cfg.json.challengeRequired, true, '全局失败达阈值后应要求人机验证');

    const fresh = await login({ username: 'ops', password: 'test-pass-123' }, '203.0.113.99');
    assert.equal(fresh.status, 403, '换新 IP 也必须先过验证');
    assert.equal(fresh.json.challenge, true);

    const passed = await login(
      { username: 'ops', password: 'test-pass-123', turnstileToken: 'good-token' },
      '203.0.113.99',
    );
    assert.equal(passed.status, 200, passed.text);
    keepCookie(passed);
    assert.ok(turnstileState.calls >= 1, '应该真的去校验了 Turnstile');
  });

  await t('B5③ 同一来源并发失败不丢计数', async () => {
    const ip = '198.51.100.200';
    await Promise.all(
      Array.from({ length: 6 }, () => login({ username: 'ops', password: 'wrong' }, ip)),
    );
    const r = await login({ username: 'ops', password: 'wrong' }, ip);
    assert.equal(r.status, 429, `并发后应达到阈值被限，实际 ${r.status}`);

    // 清掉全局计数，方便下一用例
    const ok = await login({ username: 'ops', password: 'test-pass-123' }, '198.51.100.201');
    assert.equal(ok.status, 200, '全局未达阈值时应能正常登录');
    keepCookie(ok);
  });

  await t('B5③ 全局并发失败按原子累加，阈值不被稀释', async () => {
    const ips = Array.from({ length: 12 }, (_, i) => `198.51.100.${10 + i}`);
    const results = await Promise.all(ips.map((ip) => login({ username: 'ops', password: 'wrong' }, ip)));
    assert.ok(
      results.every((r) => r.status === 401 || r.status === 403),
      `不该出现异常状态：${results.map((r) => r.status).join(',')}`,
    );

    const cfg = await call('/api/auth-config', { useCookie: false });
    assert.equal(cfg.json.challengeRequired, true, '12 次并发失败后应达到挑战阈值');

    const fresh = await login({ username: 'ops', password: 'test-pass-123' }, '198.51.100.99');
    assert.equal(fresh.status, 403);
    assert.equal(fresh.json.challenge, true);
  });

  let b6Id;
  let b6JobId;

  await t('B6 预置新密钥后旧 hit key 仍可用（重建过渡期）', async () => {
    const s = await call('/api/settings');
    assert.equal(s.json.secretNextSet, true, '设置里应显示已预置新密钥');

    const okLogin = await login(
      { username: 'ops', password: 'test-pass-123', turnstileToken: 'good-token' },
      '198.51.100.98',
    );
    assert.equal(okLogin.status, 200, okLogin.text);
    keepCookie(okLogin);

    const created = await call('/api/monitors', {
      method: 'POST',
      body: { name: 'B6-轮换', url: `http://127.0.0.1:${TARGET_PORT}/ok`, cron: '*/5 * * * *' },
    });
    assert.equal(created.status, 200, created.text);
    b6Id = created.json.id;
    b6JobId = created.json.jobId;
    assert.ok(b6JobId);

    // 新建的 job 应该已经用「预置的下一代」key
    const nextKey = hitKey('u'.repeat(48), b6Id);
    const job = cronState.jobs.get(b6JobId);
    assert.ok(String(job.url).includes(`k=${nextKey}`), `新 job 应直接用新 key：${job.url}`);

    // 模拟「轮换前建好的远端 job 里存的旧 k」
    const oldKey = hitKey('s'.repeat(48), b6Id);
    const r = await call(`/api/hit?id=${b6Id}&k=${oldKey}`, { useCookie: false });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true, `旧 key 应仍能验签：${r.text}`);

    const r2 = await call(`/api/hit?id=${b6Id}&k=${nextKey}`, { useCookie: false });
    assert.equal(r2.json.ok, true, '新 key 也要能用');
  });

  await t('B6 错误 key 也返回 200 + ok:false', async () => {
    const r = await call(`/api/hit?id=${b6Id}&k=totally-wrong-key`, { useCookie: false });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.error, undefined, '错误细节只进日志，不回给调用方');
  });

  await t('B6 一键重建把远端 job 换成新 key', async () => {
    const rb = await call('/api/cron/rebuild-all', { method: 'POST' });
    assert.equal(rb.status, 200, rb.text);
    assert.ok(rb.json.rebuilt >= 1, JSON.stringify(rb.json));

    assert.equal(rb.json.nextSecretInUse, true);

    const job = cronState.jobs.get(b6JobId);
    const newKey = hitKey('u'.repeat(48), b6Id);
    assert.ok(String(job.url).includes(`k=${newKey}`), `远端应换新 key：${job.url}`);

    const r = await call(`/api/hit?id=${b6Id}&k=${newKey}`, { useCookie: false });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
  });

  /* ================================================================== *
   * 阶段三：切换主密钥（不需要知道旧值）
   * ================================================================== */

  console.log('\n阶段三：把 SESSION_SECRET 换成预置的新值（B6）');

  await stopWorker();
  await startWorker({ ADMIN_USERNAME: 'ops', SESSION_SECRET: 'u'.repeat(48) }, ['--test-scheduled']);

  await t('切主密钥后远端 job 的 key 仍然有效（不用重建）', async () => {
    const key = hitKey('u'.repeat(48), b6Id);
    const r = await call(`/api/hit?id=${b6Id}&k=${key}`, { useCookie: false });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true, `换完主密钥应该照常跑：${r.text}`);
  });

  await t('切换后旧 key 作废', async () => {
    const r = await call(`/api/hit?id=${b6Id}&k=${hitKey('s'.repeat(48), b6Id)}`, { useCookie: false });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, false, '旧 key 不该再被接受');
    assert.equal(r.json.error, undefined, '错误细节只进日志，不回给调用方');
  });

  await t('设置页回到「正常」状态', async () => {
    const login2 = await call('/api/login', {
      method: 'POST',
      body: { username: 'ops', password: 'test-pass-123' },
      useCookie: false,
    });
    assert.equal(login2.status, 200, login2.text);
    cookie = (login2.headers.get('set-cookie') || '').split(';')[0];
    const st = await call('/api/settings');
    assert.equal(st.json.secretNextSet, false);
  });

  /* ================================================================== *
   * 阶段三：SESSION_SECRET 缺失
   * ================================================================== */

  console.log('\n阶段四：SESSION_SECRET 缺失（B4）');

  console.log('\n审计修复回归');

  await t('HTML 页面也带安全响应头（静态资源头不可变也不能炸）', async () => {
    for (const p of ['/', '/login', '/admin']) {
      const r = await call(p, { useCookie: false });
      assert.equal(r.status, 200, `${p} → ${r.status}`);
      assert.equal(r.headers.get('x-frame-options'), 'DENY', p);
      assert.match(r.headers.get('content-security-policy') || '', /script-src 'self'/, p);
    }
  });

  await t('非法 id 返回 404 而不是 500', async () => {
    const cases = [
      ['POST', '/api/monitors/abc/toggle'],
      ['GET', '/api/monitors/abc/checks'],
      ['DELETE', '/api/monitors/abc'],
      ['POST', '/api/monitors/abc/test'],
      ['PUT', '/api/monitors/abc'],
    ];
    for (const [method, path] of cases) {
      const r = await call(path, { method, body: method === 'PUT' ? {} : undefined });
      assert.equal(r.status, 404, `${method} ${path} → ${r.status} ${r.text}`);
    }
  });

  await t('请求方法按配置生效：POST 命中、改成 GET 后 405', async () => {
    const target = `http://127.0.0.1:${TARGET_PORT}/method-only-post`;
    const base = { name: '方法站', url: target, cron: '*/5 * * * *', trigger: 'cf', alert: false };
    const mk = await call('/api/monitors', { method: 'POST', body: { ...base, method: 'POST' } });
    assert.equal(mk.status, 200, mk.text);
    const id = mk.json.id;

    const list = await call('/api/monitors');
    const key = list.json.monitors.find((x) => x.id === id).hitKey;
    assert.equal(list.json.monitors.find((x) => x.id === id).method, 'POST');

    const ok = await call(`/api/hit?id=${id}&k=${key}`, { useCookie: false });
    assert.equal(ok.json.ok, true, ok.text);
    assert.equal(ok.json.status, 200);

    const up = await call(`/api/monitors/${id}`, { method: 'PUT', body: { ...base, method: 'GET' } });
    assert.equal(up.status, 200, up.text);

    const bad = await call(`/api/hit?id=${id}&k=${key}`, { useCookie: false });
    assert.equal(bad.json.ok, false);
    assert.equal(bad.json.status, 405, 'GET 打到只收 POST 的靶点应该是 405');
  });

  await t('超时 × 重试超过单次检查预算时拒绝保存', async () => {
    const r = await call('/api/monitors', {
      method: 'POST',
      body: { name: '太慢', url: `http://127.0.0.1:${TARGET_PORT}/slow`, cron: '*/5 * * * *', timeout: 60, retryCount: 5, retryInterval: 3, trigger: 'cf' },
    });
    assert.equal(r.status, 400, r.text);
    assert.match(r.json.error, /上限/);
  });

  await t('期望状态码格式非法时拒绝', async () => {
    const r = await call('/api/monitors', {
      method: 'POST',
      body: { name: '坏状态码', url: `http://127.0.0.1:${TARGET_PORT}/ok`, cron: '*/5 * * * *', expectStatus: 'abc', trigger: 'cf' },
    });
    assert.equal(r.status, 400, r.text);
    assert.match(r.json.error, /状态码/);
  });

  await t('手动测试也走状态机：state 变成 fail', async () => {
    const mk = await call('/api/monitors', {
      method: 'POST',
      body: { name: '手动测', url: `http://127.0.0.1:${TARGET_PORT}/fail`, cron: '0 0 1 1 *', trigger: 'cf', alert: false },
    });
    const id = mk.json.id;
    const r = await call(`/api/monitors/${id}/test`, { method: 'POST' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.state, 'fail');

    const list = await call('/api/monitors');
    assert.equal(list.json.monitors.find((x) => x.id === id).state, 'fail', '状态列应该跟着手动测试走');
  });

  await t('导入配置：新建、去重、坏条目单独报错', async () => {
    const payload = {
      version: 1,
      monitors: [
        {
          name: '导入站',
          url: `http://127.0.0.1:${TARGET_PORT}/imported`,
          cron: '*/5 * * * *',
          trigger: 'cf',
          method: 'HEAD',
          timeout: 10,
          retryCount: 1,
          retryInterval: 2,
          expectStatus: '2xx',
          keyword: '',
          enabled: false,
          alert: false,
        },
        {
          name: '导入站-外部',
          url: `http://127.0.0.1:${TARGET_PORT}/imported-ext`,
          cron: '*/10 * * * *',
          trigger: 'cronjob',
          enabled: false,
          alert: false,
        },
        { name: '导入站-坏', url: 'ftp://nope', cron: '*/5 * * * *', trigger: 'cf' },
      ],
    };

    const r1 = await call('/api/import', { method: 'POST', body: payload });
    assert.equal(r1.status, 200, r1.text);
    assert.equal(r1.json.created, 2, r1.text);
    assert.equal(r1.json.skipped, 0);
    assert.equal(r1.json.jobs, 1, 'cronjob 触发的条目应该建一个远端任务');
    assert.equal(r1.json.failed.length, 1, '坏条目单独报错，不影响其它');
    assert.match(r1.json.failed[0].error, /http/);

    // 再导一次：名称+地址相同，全部跳过
    const r2 = await call('/api/import', { method: 'POST', body: payload });
    assert.equal(r2.json.created, 0);
    assert.equal(r2.json.skipped, 2);

    const list = await call('/api/monitors');
    const m = list.json.monitors.find((x) => x.name === '导入站');
    assert.ok(m, '导入的监控应该在列表里');
    assert.equal(m.method, 'HEAD', '方法要跟着文件走');
    assert.equal(m.enabled, false, '文件里是暂停的，导入后不能自己跑起来');
  });

  await t('导入配置：格式不对直接 400', async () => {
    const bad = await call('/api/import', { method: 'POST', body: { hello: 1 } });
    assert.equal(bad.status, 400, bad.text);
    assert.match(bad.json.error, /monitors/);

    const empty = await call('/api/import', { method: 'POST', body: { monitors: [] } });
    assert.equal(empty.status, 400);
  });

  await t('导出配置不含任何密钥', async () => {
    const r = await call('/api/export');
    assert.equal(r.status, 200, r.text);
    assert.ok(Array.isArray(r.json.monitors) && r.json.monitors.length > 0);
    assert.ok(r.json.monitors[0].name, '导出应包含监控名');
    const s = JSON.stringify(r.json);
    assert.ok(!/bot_token|tgBotToken|SESSION_SECRET|api_key|CRONJOB_API_KEY/i.test(s), '导出里不该出现密钥字段');
  });

  console.log('\n第二轮审计回归（N1–N4 / P1–P2）');

  await t('N1 新建监控首检成功不推「已恢复」', async () => {
    await fetch(`${TG_BASE}/__reset`);
    const mk = await call('/api/monitors', {
      method: 'POST',
      body: { name: 'N1-首检正常', url: `http://127.0.0.1:${TARGET_PORT}/ok`, cron: '0 0 1 1 *', trigger: 'cf', alert: true },
    });
    assert.equal(mk.status, 200, mk.text);
    const r = await call(`/api/monitors/${mk.json.id}/test`, { method: 'POST' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.result.ok, true, '检查本身应该成功');
    await sleep(1200);
    const msgs = await tgMessages();
    assert.equal(msgs.length, 0, `首检成功不该推任何告警，实际收到：${JSON.stringify(msgs)}`);
  });

  await t('N1 新建监控首检失败仍推一条故障告警', async () => {
    await fetch(`${TG_BASE}/__reset`);
    const mk = await call('/api/monitors', {
      method: 'POST',
      body: { name: 'N1-首检故障', url: `http://127.0.0.1:${TARGET_PORT}/fail`, cron: '0 0 1 1 *', trigger: 'cf', alert: true },
    });
    const r = await call(`/api/monitors/${mk.json.id}/test`, { method: 'POST' });
    assert.equal(r.json.result.ok, false);
    await waitFor(async () => (await tgMessages()).length >= 1, 15000);
    const msgs = await tgMessages();
    assert.equal(msgs.length, 1, `首检失败应推 1 条，实际 ${msgs.length} 条`);
  });

  await t('N2 HEAD + 关键字被拒绝，GET + 关键字照常', async () => {
    const bad = await call('/api/monitors', {
      method: 'POST',
      body: { name: 'N2-HEAD', url: `http://127.0.0.1:${TARGET_PORT}/kw`, cron: '*/5 * * * *', trigger: 'cf', method: 'HEAD', keyword: 'needle' },
    });
    assert.equal(bad.status, 400, bad.text);
    assert.match(bad.json.error, /HEAD/);

    const ok = await call('/api/monitors', {
      method: 'POST',
      body: { name: 'N2-GET', url: `http://127.0.0.1:${TARGET_PORT}/kw`, cron: '*/5 * * * *', trigger: 'cf', method: 'GET', keyword: 'needle' },
    });
    assert.equal(ok.status, 200, ok.text);

    // 编辑成 HEAD 也要拦住，不能只有新建校验
    const id = ok.json.id;
    const put = await call(`/api/monitors/${id}`, {
      method: 'PUT',
      body: { name: 'N2-GET', url: `http://127.0.0.1:${TARGET_PORT}/kw`, cron: '*/5 * * * *', trigger: 'cf', method: 'HEAD', keyword: 'needle' },
    });
    assert.equal(put.status, 400, put.text);
    assert.match(put.json.error, /HEAD/);
  });

  await t('N3 settings 为空对象时不谎报已恢复', async () => {
    const mk = (name, url) => ({
      monitors: [{ name, url, cron: '*/5 * * * *', trigger: 'cf', enabled: false, alert: false }],
    });

    const withEmpty = await call('/api/import', {
      method: 'POST',
      body: { ...mk('N3-空设置', `http://127.0.0.1:${TARGET_PORT}/n3a`), settings: {} },
    });
    assert.equal(withEmpty.status, 200, withEmpty.text);
    assert.equal(withEmpty.json.created, 1);
    assert.equal(withEmpty.json.settingsRestored, false, 'settings 是空对象，什么都没恢复');

    const noSettings = await call('/api/import', {
      method: 'POST',
      body: mk('N3-无设置', `http://127.0.0.1:${TARGET_PORT}/n3b`),
    });
    assert.equal(noSettings.json.settingsRestored, false);
  });

  await t('N3 带有效设置项时恢复并置 true', async () => {
    const r = await call('/api/import', {
      method: 'POST',
      body: {
        monitors: [{ name: 'N3-带设置', url: `http://127.0.0.1:${TARGET_PORT}/n3c`, cron: '*/5 * * * *', trigger: 'cf', enabled: false, alert: false }],
        settings: { showUrl: true },
      },
    });
    assert.equal(r.json.settingsRestored, true, r.text);

    const st = await call('/api/status', { useCookie: false });
    assert.equal(st.json.showUrl, true, '设置应真的写进去了');

    // 复原，别影响后面的用例
    await call('/api/settings', { method: 'POST', body: { showUrl: false } });
  });

  await t('P2 每个监控只保留最近 50 条检查记录', async () => {
    const mk = await call('/api/monitors', {
      method: 'POST',
      body: { name: 'P2-清理', url: `http://127.0.0.1:${TARGET_PORT}/ok`, cron: '*/5 * * * *', trigger: 'cf', alert: false },
    });
    const id = mk.json.id;
    const list = await call('/api/monitors');
    const key = list.json.monitors.find((x) => x.id === id).hitKey;
    for (let i = 0; i < 60; i++) await call(`/api/hit?id=${id}&k=${key}`, { useCookie: false });

    const before = await call(`/api/monitors/${id}/checks?limit=200`);
    assert.equal(before.json.checks.length, 60, '先塞满 60 条');

    // 清理默认在 04:00，测试里用 CLEANUP_CRON 让它每个 tick 都跑
    await stopWorker();
    await startWorker({ CLEANUP_CRON: '* * * * *' }, ['--test-scheduled']);
    // 重启后 SESSION_SECRET 回到默认值，旧 cookie 失效，重新登一次
    let re = await call('/api/login', { method: 'POST', useCookie: false, body: { username: 'ops', password: 'test-pass-123' } });
    if (re.status !== 200) {
      re = await call('/api/login', { method: 'POST', useCookie: false, body: { username: 'admin', password: 'test-pass-123' } });
    }
    assert.equal(re.status, 200, `重启后重新登录失败：${re.text}`);
    cookie = (re.headers.get('set-cookie') || '').split(';')[0];

    await scheduledTick();
    await waitFor(async () => (await call(`/api/monitors/${id}/checks?limit=200`)).json.checks.length <= 50, 25000);

    const after = await call(`/api/monitors/${id}/checks?limit=200`);
    assert.equal(after.json.checks.length, 50, '每个监控只保留最近 50 条');
    assert.deepEqual(
      after.json.checks.map((c) => c.ts),
      before.json.checks.slice(0, 50).map((c) => c.ts),
      '留下的必须是最新那 50 条',
    );

    const st = await call('/api/status', { useCookie: false });
    assert.equal(st.json.monitors.find((m) => m.id === id).heartbeat.length, 40, '心跳条仍是 40 个灯');
  });

  await t('N4 窗口过期后 auth-config 与登录判定一致', async () => {
    await stopWorker();
    const old = Date.now() - 20 * 60 * 1000;
    await runSql(
      `DELETE FROM login_throttle WHERE key = 'global';\n` +
        `INSERT INTO login_throttle (key, fails, first_ts, last_ts) VALUES ('global', 15, ${old}, ${old});\n`,
    );
    await startWorker({}, ['--test-scheduled']);

    const cfg = await call('/api/auth-config', { useCookie: false });
    assert.equal(cfg.status, 200, cfg.text);
    assert.equal(cfg.json.challengeRequired, false, '20 分钟前的记录已过期，不该再要求人机验证');

    // 用户名可能被 B7 改过，两个都试
    let r = await call('/api/login', { method: 'POST', useCookie: false, body: { username: 'ops', password: 'test-pass-123' } });
    if (r.status !== 200) {
      r = await call('/api/login', { method: 'POST', useCookie: false, body: { username: 'admin', password: 'test-pass-123' } });
    }
    assert.equal(r.status, 200, `窗口过期后登录不该再要 token：${r.text}`);
    cookie = (r.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie.includes('aas_session='), cookie);
  });

  await stopWorker();
  await startWorker({ SESSION_SECRET: 'short' }, ['--test-scheduled']);

  await t('没有有效 SESSION_SECRET 时登录返回 500（B4）', async () => {
    const r = await login({ username: 'ops', password: 'test-pass-123' }, '203.0.113.50');
    assert.equal(r.status, 500, r.text);
    assert.match(r.json.error, /SESSION_SECRET/);
  });

  await t('需鉴权接口返回 500 而不是用默认串验签（B4）', async () => {
    const r = await call('/api/monitors', { useCookie: false });
    assert.equal(r.status, 500);
    assert.match(r.json.error, /SESSION_SECRET/);
  });

  await t('用仓库旧默认串自签的 cookie 被拒（B4）', async () => {
    const exp = Date.now() + 3600 * 1000;
    const sig = b64url(crypto.createHmac('sha256', 'insecure-dev-secret-change-me').update(`session.${exp}`).digest());
    const r = await call('/api/monitors', {
      useCookie: false,
      headers: { Cookie: `aas_session=${exp}.${sig}` },
    });
    assert.equal(r.status, 500, '没配密钥就该整体拒绝');
  });

  await t('/api/session 返回 500（B4）', async () => {
    const r = await call('/api/session', { useCookie: false });
    assert.equal(r.status, 500);
  });

  await t('公开状态页仍可用，/api/hit 仍是 200（B4）', async () => {
    const st = await call('/api/status', { useCookie: false });
    assert.equal(st.status, 200);
    const hit = await call(`/api/hit?id=${b6Id}&k=whatever`, { useCookie: false });
    assert.equal(hit.status, 200);
    assert.equal(hit.json.ok, false);
  });

  console.log(`\n结果: 通过 ${pass}, 失败 ${failed}`);
}

main()
  .catch((e) => {
    failed++;
    console.error('\n致命错误:', e.message);
  })
  .finally(async () => {
    try {
      wrangler?.kill('SIGTERM');
    } catch {}
    cronServer.close();
    targetServer.close();
    tgServer.close();
    turnstileServer.close();
    try {
      rmSync(STATE, { recursive: true, force: true });
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
    process.exit(failed ? 1 : 0);
  });
