/**
 * cron 表达式 ⇄ cron-job.org schedule 对象
 *
 * cron-job.org 不接受 cron 字符串，只接受数组：
 *   { timezone, expiresAt, minutes[], hours[], mdays[], months[], wdays[] }
 * 其中 [-1] 表示「全部」。
 */

const FIELDS = [
  { key: 'minutes', lo: 0, hi: 59, label: '分钟' },
  { key: 'hours', lo: 0, hi: 23, label: '小时' },
  { key: 'mdays', lo: 1, hi: 31, label: '日' },
  { key: 'months', lo: 1, hi: 12, label: '月' },
  { key: 'wdays', lo: 0, hi: 7, label: '星期' }, // 7 也代表周日，会归一成 0
];

export class CronError extends Error {}

/** 展开单个字段，返回排序后的数组；全量覆盖时返回 [-1] */
function expandField(raw, lo, hi, label) {
  const field = String(raw).trim();
  if (field === '') throw new CronError(`${label} 不能为空`);
  if (field === '*') return [-1];

  const out = new Set();

  for (const part of field.split(',')) {
    const p = part.trim();
    if (p === '') throw new CronError(`${label} 里有空的项`);

    let step = 1;
    let range = p;
    const slash = p.indexOf('/');
    if (slash !== -1) {
      range = p.slice(0, slash);
      const s = p.slice(slash + 1);
      if (!/^\d+$/.test(s)) throw new CronError(`${label} 的步长 "${s}" 不合法`);
      step = Number(s);
      if (step < 1) throw new CronError(`${label} 的步长必须 ≥ 1`);
    }

    let start;
    let end;
    if (range === '*') {
      start = lo;
      end = hi;
    } else if (range.includes('-')) {
      const [a, b] = range.split('-');
      if (!/^\d+$/.test(a) || !/^\d+$/.test(b)) throw new CronError(`${label} 的区间 "${range}" 不合法`);
      start = Number(a);
      end = Number(b);
    } else {
      if (!/^\d+$/.test(range)) throw new CronError(`${label} 的值 "${range}" 不合法`);
      start = end = Number(range);
    }

    if (start < lo || end > hi) throw new CronError(`${label} 超出范围 ${lo}-${hi}`);
    if (start > end) throw new CronError(`${label} 区间起点大于终点`);

    for (let v = start; v <= end; v += step) out.add(v);
  }

  // 周日 7 → 0
  if (label === '星期') {
    if (out.has(7)) {
      out.delete(7);
      out.add(0);
    }
  }

  const values = [...out].sort((a, b) => a - b);
  if (values.length === hi - lo + 1) return [-1];
  return values;
}

/**
 * 解析 5 段 cron，返回 cron-job.org 的 schedule 对象
 * @param {string} expr  如 "*\/5 * * * *"、"0 8 * * 1-5"
 * @param {string} timezone  IANA 时区
 */
export function parseCron(expr, timezone = 'Asia/Shanghai') {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new CronError('cron 表达式必须是 5 段：分 时 日 月 周，例如 "*/5 * * * *"');
  }

  const schedule = { timezone, expiresAt: 0 };
  FIELDS.forEach((f, i) => {
    schedule[f.key] = expandField(parts[i], f.lo, f.hi, f.label || FIELDS[i].label || f.key);
  });

  // 人类可读的字段名
  return schedule;
}

/** 把等差序列压回 step 形式（如每 5 分钟），压缩不了就老实罗列 */
function fmtField(arr, lo, hi) {
  if (!Array.isArray(arr) || arr.length === 0) return '*';
  if (arr.length === 1 && arr[0] === -1) return '*';
  if (arr.length === 1) return String(arr[0]);

  const step = arr[1] - arr[0];
  const last = arr[arr.length - 1];
  const contiguous = arr.every((v, i) => i === 0 || v - arr[i - 1] === step);

  // 连续区间：1,2,3,4,5 → 1-5（少于 3 个值就直接罗列，1,2 写成 1-2 反而费解）
  if (step === 1) {
    if (!contiguous || arr.length < 3) return arr.join(',');
    if (arr[0] === lo && last === hi) return '*';
    return `${arr[0]}-${last}`;
  }

  const coversTail = last + step > hi;

  // 0,5,...,55 → */5
  if (arr[0] === lo && coversTail) return `*/${step}`;
  // 3,5,7（到上界）→ 3-59/2
  if (arr.length >= 3 && contiguous && coversTail) return `${arr[0]}-${hi}/${step}`;
  return arr.join(',');
}

/** 把 schedule 对象反向拼成 5 段 cron，用于展示 */
export function stringifyCron(schedule) {
  if (!schedule) return '* * * * *';
  return [
    fmtField(schedule.minutes, 0, 59),
    fmtField(schedule.hours, 0, 23),
    fmtField(schedule.mdays, 1, 31),
    fmtField(schedule.months, 1, 12),
    fmtField(schedule.wdays, 0, 6),
  ].join(' ');
}

const WD = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** 把 cron 翻译成人话，覆盖常见形态，翻不了就返回原表达式 */
export function describeCron(expr) {
  const p = String(expr || '').trim().split(/\s+/);
  if (p.length !== 5) return String(expr || '');
  const [mi, ho, dom, mon, dow] = p;

  const everyN = (field, unit) => {
    const m = /^\*\/(\d+)$/.exec(field);
    return m ? Number(m[1]) : null;
  };

  // */N * * * *
  let n = everyN(mi, '分钟');
  if (n && ho === '*' && dom === '*' && mon === '*' && dow === '*') return `每 ${n} 分钟`;

  // 0 */N * * *
  n = everyN(ho, '小时');
  if (mi === '0' && n && dom === '*' && mon === '*' && dow === '*') return `每 ${n} 小时`;

  // 固定分钟 + 固定小时 + 每天
  if (/^\d+$/.test(mi) && /^\d+$/.test(ho) && dom === '*' && mon === '*') {
    const t = `${String(ho).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
    if (dow === '*') return `每天 ${t}`;
    if (/^\d$/.test(dow)) return `每${WD[Number(dow) % 7]} ${t}`;
    if (/^\d-\d$/.test(dow)) {
      const [a, b] = dow.split('-').map(Number);
      return `周${a} 到 周${b} 的 ${t}`;
    }
  }

  // 每小时第 N 分钟
  if (/^\d+$/.test(mi) && ho === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `每小时第 ${mi} 分`;
  }

  if (expr.trim() === '* * * * *') return '每分钟';
  return expr;
}

/** 校验并返回 { schedule, cron } */
export function buildSchedule(expr, timezone) {
  const schedule = parseCron(expr, timezone || 'Asia/Shanghai');
  return { schedule, cron: stringifyCron(schedule), description: describeCron(expr) };
}
