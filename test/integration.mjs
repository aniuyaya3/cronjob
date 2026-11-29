/**
 * 端到端测试：wrangler dev（真实 workerd + D1）+ 假 cron-job.org + 假靶站
 *
 *   node test/integration.mjs
 *
 * 验证：登录鉴权 → 新建监控（真实调用 cron-job.org API 建 job）→ /api/hit 抓取 →
 *       D1 落库 → 状态页统计 → 编辑/暂停/删除同步到远端 → 同步检查
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { rmSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const ROOT = path.resolve(import.meta.dirname, '..');
const WORKER_PORT = 8791;
const CRON_PORT = 8792;
const TARGET_PORT = 8793;
const BASE = `http://127.0.0.1:${WORKER_PORT}`;
const STATE = mkdtempSync(path.join(tmpdir(), 'aas-state-'));

let pass = 0;
let failed = 0;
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

/* ---------------- 假靶站 ---------------- */

let flakyCount = 0;
const targetServer = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${TARGET_PORT}`);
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

const listen = (server, port) =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

/* ---------------- Worker ---------------- */

let wrangler = null;

async function startWorker() {
  const args = [
    'dev',
    '--port',
    String(WORKER_PORT),
    '--ip',
    '127.0.0.1',
    '--persist-to',
    STATE,
    '--var',
    'ADMIN_USERNAME:admin',
    '--var',
    'ADMIN_PASSWORD:test-pass-123',
    '--var',
    `SESSION_SECRET:${'s'.repeat(48)}`,
    '--var',
    'CRONJOB_API_KEY:test-key',
    '--var',
    `CRON_API_BASE:http://127.0.0.1:${CRON_PORT}`,
  ];
  wrangler = spawn(path.join(ROOT, 'node_modules/.bin/wrangler'), args, {
    cwd: ROOT,
    env: { ...process.env, CI: 'true', NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let log = '';
  wrangler.stdout.on('data', (d) => (log += d));
  wrangler.stderr.on('data', (d) => (log += d));

  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch {
      /* 还没起来 */
    }
    if (wrangler.exitCode !== null) break;
  }
  throw new Error(`wrangler dev 启动失败：\n${log.slice(-3000)}`);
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
  await seedLegacyTables();
  console.log('wrangler dev 启动中…');
  await startWorker();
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

  await t('错误 key 返回 403', async () => {
    const r = await call(`/api/hit?id=${id1}&k=wrong-key-value`, { useCookie: false });
    assert.equal(r.status, 403);
  });

  await t('不存在的 id 返回 403（先校验签名）', async () => {
    const r = await call('/api/hit?id=9999&k=whatever', { useCookie: false });
    assert.equal(r.status, 403);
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
    assert.equal(up.uptime.h24, 100);
    assert.equal(up.last.ok, true);
    assert.equal(down.uptime.h24, 0);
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
    assert.equal(m.total.h24, 3);
    assert.equal(m.uptime.h24, 66.67);
    assert.equal(m.last.ok, false);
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
    try {
      rmSync(STATE, { recursive: true, force: true });
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
    process.exit(failed ? 1 : 0);
  });
