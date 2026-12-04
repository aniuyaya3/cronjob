/**
 * 实际执行一次检查，并把结果写进 D1。
 * 由 cron-job.org 定时调用 /api/hit 触发，也可以在 UI 里手动触发。
 */

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:157.0) Gecko/20100101 Firefox/157.0',
];

/**
 * 判断 HTTP 状态码是否符合期望
 * 支持：'2xx' / '200' / '200-299' / '2xx,3xx' / '200,204'
 */
export function matchExpectStatus(status, expect) {
  const rule = String(expect || '2xx').trim().toLowerCase();
  if (!rule || rule === '*' || rule === 'any') return true;

  return rule.split(',').some((tokenRaw) => {
    const token = tokenRaw.trim();
    if (!token) return false;

    if (/^\d{3}$/.test(token)) return status === Number(token);

    if (/^\dxx$/.test(token)) return Math.floor(status / 100) === Number(token[0]);

    const m = /^(\d{3})-(\d{3})$/.exec(token);
    if (m) return status >= Number(m[1]) && status <= Number(m[2]);

    return false;
  });
}

function classifyError(err) {
  const name = err?.name || '';
  const msg = String(err?.message || err || '');
  if (name === 'TimeoutError' || /timed? ?out/i.test(msg)) return '超时';
  if (/dns|resolve|getaddrinfo|ENOTFOUND/i.test(msg)) return 'DNS 解析失败';
  if (/refused|ECONNREFUSED/i.test(msg)) return '连接被拒绝';
  if (/certificate|tls|ssl|CERT/i.test(msg)) return '证书错误';
  return msg.slice(0, 200) || '未知错误';
}

/**
 * @returns {{ok:boolean,status:number,duration:number,error:string|null,checkedAt:number}}
 */
export async function runCheck(monitor) {
  const started = Date.now();
  const timeoutMs = Math.min(60, Math.max(5, monitor.timeout || 15)) * 1000;

  let status = 0;
  let error = null;
  let bodyText = null;
  let truncated = false;

  try {
    const res = await fetch(monitor.url, {
      method: monitor.method || 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)],
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Cache-Control': 'no-cache',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    status = res.status;

    if (monitor.keyword) {
      // 需要读 body 才能做关键字匹配（限制 256KB，避免大文件拖死）
      const reader = res.body?.getReader();
      if (reader) {
        const chunks = [];
        let size = 0;
        while (size < 256 * 1024) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          size += value.length;
        }
        reader.cancel().catch(() => {});
        // 循环是因为撞上 256KB 上限退出的：后面的内容根本没读到，失败原因里要说清楚
        truncated = size >= 256 * 1024;
        const merged = new Uint8Array(size);
        let off = 0;
        for (const c of chunks) {
          merged.set(c, off);
          off += c.length;
        }
        bodyText = new TextDecoder('utf-8', { fatal: false }).decode(merged);
      }
    } else if (res.body) {
      await res.body.cancel().catch(() => {});
    }
  } catch (e) {
    error = classifyError(e);
  }

  const duration = Date.now() - started;

  let ok = !error && matchExpectStatus(status, monitor.expect_status);
  if (ok && monitor.keyword) {
    if (!bodyText || !bodyText.includes(monitor.keyword)) {
      ok = false;
      error = truncated
        ? `响应里没找到关键字「${monitor.keyword}」（只读了前 256KB，后面的内容没检查）`
        : `响应里没找到关键字「${monitor.keyword}」`;
    }
  }
  if (!ok && !error) error = `状态码 ${status} 不符合期望 ${monitor.expect_status || '2xx'}`;

  return { ok, status, duration, error, checkedAt: started };
}

/* ------------------------------------------------------------------ *
 * 失败重试
 * ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 带重试的检查：失败后按 retry_interval 秒重试，最多 retry_count 次。
 * 返回结构与 runCheck 一致，额外带 attempts（实际尝试次数）。
 */
export async function runCheckWithRetry(monitor) {
  const retries = Math.max(0, Math.min(5, Number(monitor.retry_count) || 0));
  const interval = Math.max(1, Math.min(30, Number(monitor.retry_interval) || 3));

  let result;
  for (let i = 0; i <= retries; i++) {
    result = await runCheck(monitor);
    result.attempts = i + 1;
    if (result.ok) break;
    if (i < retries) await sleep(interval * 1000);
  }

  if (!result.ok && result.attempts > 1) {
    result.error = `${result.error || '检查失败'}（已重试 ${result.attempts - 1} 次仍失败）`;
  }
  return result;
}

/**
 * 写入一条检查记录，并更新 monitor 的冗余字段。
 *
 * UPDATE 带 `last_ts <= ?1`：两条检查并发时（定时任务和手动测试撞上），
 * 后结束但开始更早的那条不会把更新的结果盖回去，状态跃迁也只会被最新的那条认领。
 */
export async function recordCheck(env, monitor, result, source = 'cron-job.org') {
  const now = Date.now();
  const ts = result.checkedAt || now;
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO checks (monitor_id, ts, ok, status, duration, error, source) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
    ).bind(monitor.id, ts, result.ok ? 1 : 0, result.status, result.duration, result.error, source),
    env.DB.prepare(
      'UPDATE monitors SET last_ts = ?1, last_ok = ?2, last_status = ?3, last_duration = ?4, last_error = ?5\n        WHERE id = ?6 AND last_ts <= ?1',
    ).bind(ts, result.ok ? 1 : 0, result.status, result.duration, result.error, monitor.id),
  ]);
  return result;
}
