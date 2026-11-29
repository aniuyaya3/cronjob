/**
 * cron-job.org REST API 客户端
 * 文档：https://docs.cron-job.org/rest-api.html
 *
 * 免费账号限制：100 次 API 调用/天（赞助会员 5000）。
 * 所以本模块只在「用户显式操作」时调用，绝不定时轮询。
 * 另有限速：PUT /jobs（创建）1 次/秒、5 次/分钟；其余 5 次/秒。
 */

const DEFAULT_BASE = 'https://api.cron-job.org';

export class CronApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'CronApiError';
    this.status = status;
  }
}

export function hasCronApi(env) {
  return Boolean(env.CRONJOB_API_KEY);
}

export function createClient(env) {
  if (!env.CRONJOB_API_KEY) {
    throw new CronApiError('未配置 CRONJOB_API_KEY（cron-job.org 控制台 → Settings → API key）', 0);
  }
  const base = (env.CRON_API_BASE || DEFAULT_BASE).replace(/\/$/, '');

  async function request(method, path, body, attempt = 0) {
    let res;
    try {
      res = await fetch(base + path, {
        method,
        headers: {
          Authorization: `Bearer ${env.CRONJOB_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      throw new CronApiError(`连不上 cron-job.org：${e?.message || e}`, 0);
    }

    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      /* 非 JSON 响应 */
    }

    if (!res.ok) {
      // 429：批量建任务时很容易撞上「5 次/分钟」，等一下重试比直接失败好
      if (res.status === 429 && attempt < 2) {
        const retryAfter = Number(res.headers.get('Retry-After')) || 0;
        const waitMs = Math.min(25000, retryAfter > 0 ? retryAfter * 1000 : 12000);
        await new Promise((r) => setTimeout(r, waitMs));
        return request(method, path, body, attempt + 1);
      }

      const detail = json?.error || json?.message || text.slice(0, 200) || '';
      let hint = '';
      if (res.status === 401) hint = '（API key 无效）';
      if (res.status === 403) hint = '（API key 被 IP 限制，或没有权限）';
      if (res.status === 429) hint = '（超出调用配额或频率限制，已自动重试仍未通过）';
      throw new CronApiError(`cron-job.org ${res.status}${hint} ${detail}`.trim(), res.status);
    }
    return json || {};
  }

  return {
    listJobs: () => request('GET', '/jobs'),
    getJob: (id) => request('GET', `/jobs/${id}`),
    createJob: (job) => request('PUT', '/jobs', { job }),
    updateJob: (id, delta) => request('PATCH', `/jobs/${id}`, { job: delta }),
    deleteJob: (id) => request('DELETE', `/jobs/${id}`),
    jobHistory: (id) => request('GET', `/jobs/${id}/history`),
  };
}

/**
 * 构造交给 cron-job.org 的 job 定义
 * 关键：URL 指向本站 /api/hit，而不是目标站本身。
 * 这样每次检查都会经过 Worker，才能记录耗时/状态码/历史，状态页才有数据。
 */
export function buildJobPayload(monitor, origin) {
  const url = `${origin}/api/hit?id=${monitor.id}&k=${monitor.hitKey}`;
  const retries = Math.max(0, Math.min(5, Number(monitor.retryCount) || 0));
  const interval = Math.max(1, Math.min(30, Number(monitor.retryInterval) || 3));
  const perTry = monitor.timeout || 15;
  // 最坏情况：每次尝试都跑满超时，中间还要等重试间隔；再留 5 秒余量
  const worstCase = perTry * (retries + 1) + interval * retries + 5;
  return {
    url,
    // 标题不带目标站地址：cron-job.org 只该知道回调地址，不该知道我们在监控谁
    title: `[uptime] ${monitor.name}`.slice(0, 120),
    enabled: Boolean(monitor.enabled),
    saveResponses: false,
    // 比目标站超时多留 5 秒，避免 Worker 还没返回 cron-job.org 就先超时
    requestTimeout: Math.min(60, Math.max(10, worstCase)),
    redirectSuccess: true,
    requestMethod: 0,
    schedule: monitor.schedule,
    extendedData: { headers: {} },
    notification: {
      // 告警由本站 Telegram 负责，关掉 cron-job.org 的邮件轰炸
      onFailure: false,
      onFailureCount: 1,
      onSuccess: false,
      onDisable: true,
      onSslCertExpiry: false,
      mode: 0,
    },
  };
}

/** cron-job.org 的 JobStatus 枚举 → 可读文本 */
export const JOB_STATUS_TEXT = {
  0: '未执行',
  1: '正常',
  2: 'DNS 解析失败',
  3: '无法连接',
  4: 'HTTP 错误',
  5: '超时',
  6: '响应体过大',
  7: 'URL 无效',
  8: '内部错误',
  9: '未知错误',
  10: '被挑战页拦截',
};

/**
 * 「直连」模式的 job：URL 就是目标站本身，不经过 Worker。
 * 用于纳管 cron-job.org 上已有的任务 —— 不改动用户原来的任务，但本站也就记录不到检查结果。
 */
export function buildDirectPayload(monitor) {
  return {
    url: monitor.url,
    title: `[uptime] ${monitor.name}`.slice(0, 120),
    enabled: Boolean(monitor.enabled),
    saveResponses: false,
    requestTimeout: Math.min(60, Math.max(10, (monitor.timeout || 15) + 5)),
    redirectSuccess: true,
    requestMethod: 0,
    schedule: monitor.schedule,
    extendedData: { headers: {} },
    notification: {
      onFailure: false,
      onFailureCount: 1,
      onSuccess: false,
      onDisable: true,
      onSslCertExpiry: false,
      mode: 0,
    },
  };
}
