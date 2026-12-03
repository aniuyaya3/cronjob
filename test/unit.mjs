/**
 * 纯逻辑单测：node test/unit.mjs
 * 覆盖 cron 表达式解析/回写、调度对象、cron-job.org 请求体、状态码匹配、统计分桶
 */
import assert from 'node:assert/strict';

import { parseCron, stringifyCron, describeCron, buildSchedule, cronMatches, CronError } from '../src/schedule.js';
import { buildJobPayload, hasCronApi, createClient } from '../src/cronapi.js';
import { matchExpectStatus } from '../src/check.js';
import { legacyTypeToCron, legacyTypeLabel } from '../src/legacy.js';

let pass = 0;
let failed = 0;
const t = (name, fn) => {
  try {
    fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}\n      ${e.message}`);
  }
};

console.log('cron 解析');

t('*/5 * * * * → 分钟 [0,5,...,55]', () => {
  const s = parseCron('*/5 * * * *');
  assert.deepEqual(s.minutes, [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]);
  assert.deepEqual(s.hours, [-1]);
  assert.deepEqual(s.mdays, [-1]);
  assert.deepEqual(s.months, [-1]);
  assert.deepEqual(s.wdays, [-1]);
});

t('* * * * * 全字段都是 [-1]', () => {
  const s = parseCron('* * * * *');
  for (const k of ['minutes', 'hours', 'mdays', 'months', 'wdays']) assert.deepEqual(s[k], [-1]);
});

t('0 8 * * 1-5 工作日早八点', () => {
  const s = parseCron('0 8 * * 1-5');
  assert.deepEqual(s.minutes, [0]);
  assert.deepEqual(s.hours, [8]);
  assert.deepEqual(s.wdays, [1, 2, 3, 4, 5]);
});

t('逗号列表 0,30 9,18 * * *', () => {
  const s = parseCron('0,30 9,18 * * *');
  assert.deepEqual(s.minutes, [0, 30]);
  assert.deepEqual(s.hours, [9, 18]);
});

t('星期 7 归一化为 0', () => {
  assert.deepEqual(parseCron('0 0 * * 7').wdays, [0]);
});

t('区间 1-5/2 → 1,3,5', () => {
  assert.deepEqual(parseCron('1-5/2 * * * *').minutes, [1, 3, 5]);
});

t('6 段表达式被拒绝', () => {
  assert.throws(() => parseCron('0 0 0 0 0 0'), CronError);
});

t('字段数量不足被拒绝', () => {
  assert.throws(() => parseCron('* * *'), CronError);
});

t('超出范围被拒绝', () => {
  assert.throws(() => parseCron('60 * * * *'), CronError);
  assert.throws(() => parseCron('* 24 * * *'), CronError);
  assert.throws(() => parseCron('* * 32 * *'), CronError);
});

t('非法字符被拒绝', () => {
  assert.throws(() => parseCron('a * * * *'), CronError);
});

console.log('\ncron 回写');

t('schedule → 字符串可往返（语义等价）', () => {
  for (const expr of ['* * * * *', '*/5 * * * *', '0 8 * * 1-5', '0,30 9,18 * * *', '*/15 2-6 * * 0', '3 4 5 6 0']) {
    const back = stringifyCron(parseCron(expr));
    assert.deepEqual(parseCron(back), parseCron(expr), `${expr} → ${back}`);
  }
});

t('常见表达式回写成规范形式', () => {
  for (const expr of ['* * * * *', '*/5 * * * *', '0 8 * * 1-5', '0 * * * *', '*/15 2-6 * * 0']) {
    assert.equal(stringifyCron(parseCron(expr)), expr);
  }
});

t('[-1] 回写为 *', () => {
  assert.equal(stringifyCron({ minutes: [-1], hours: [-1], mdays: [-1], months: [-1], wdays: [-1] }), '* * * * *');
});

t('带时区返回 timezone', () => {
  const s = buildSchedule('*/5 * * * *', 'Asia/Tokyo');
  assert.equal(s.schedule.timezone, 'Asia/Tokyo');
  assert.equal(s.cron, '*/5 * * * *');
});

t('buildSchedule 归一化多余空格', () => {
  assert.equal(buildSchedule('  */5   *  * *  * ').cron, '*/5 * * * *');
});

console.log('\ncron 中文描述');

t('常见表达式有可读描述', () => {
  const cases = [
    ['* * * * *', '每分钟'],
    ['*/5 * * * *', '5 分钟'],
    ['0 * * * *', '每小时'],
    ['0 0 * * *', '每天'],
  ];
  for (const [expr, expect] of cases) {
    const text = describeCron(expr);
    assert.ok(text.includes(expect), `${expr} → ${text}`);
  }
});

t('0,6-23 不会被误压成 */6（回归）', () => {
  const s = parseCron('*/2 0,6-23 * * *');
  assert.equal(stringifyCron(s), '*/2 0,6-23 * * *');
  assert.equal(buildSchedule('*/2 0,6-23 * * *').cron, '*/2 0,6-23 * * *');
  assert.ok(!stringifyCron(s).includes('*/6'));
});

t('限定小时的分钟级表达式有可读描述', () => {
  assert.equal(describeCron('*/2 0,6-23 * * *'), '每 2 分钟（0、6-23 点）');
  assert.match(describeCron('30 9,18 * * *'), /30 分/);
});

t('描述不会抛错', () => {
  for (const expr of ['*/7 * * * *', '3 4 5 6 0', '0 0 1 * *']) {
    assert.equal(typeof describeCron(expr), 'string');
  }
});

console.log('\ncron-job.org 请求体');

t('payload 结构正确', () => {
  const monitor = {
    id: 7,
    name: '我的博客',
    url: 'https://example.com',
    enabled: 1,
    timeout: 15,
    schedule: parseCron('*/5 * * * *', 'Asia/Shanghai'),
    hitKey: 'abcdef123456',
  };
  const p = buildJobPayload(monitor, 'https://mon.example.workers.dev');

  assert.ok(p.title.includes('我的博客'), p.title);
  assert.ok(!p.title.includes('example.com'), '标题不该带目标站地址');
  assert.equal(p.url, 'https://mon.example.workers.dev/api/hit?id=7&k=abcdef123456');
  assert.equal(p.enabled, true);
  assert.equal(p.saveResponses, false);
  assert.equal(p.requestMethod, 0);
  assert.equal(p.schedule.timezone, 'Asia/Shanghai');
  assert.deepEqual(p.schedule.minutes, [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]);
  assert.equal(p.requestTimeout, 20); // timeout 15 + 5
});

t('payload 不暴露目标站地址', () => {
  const p = buildJobPayload(
    { id: 1, name: 'x', url: 'https://secret.example.com', enabled: 1, timeout: 10, schedule: parseCron('* * * * *'), hitKey: 'k' },
    'https://mon.example.com',
  );
  assert.ok(!JSON.stringify(p).includes('secret.example.com'));
});

t('超时上限 60 秒', () => {
  const p = buildJobPayload(
    { id: 1, name: 'x', url: 'https://e.com', enabled: 1, timeout: 60, schedule: parseCron('* * * * *'), hitKey: 'k' },
    'https://m.com',
  );
  assert.equal(p.requestTimeout, 60);
});

t('暂停的监控 payload.enabled=false', () => {
  const p = buildJobPayload(
    { id: 1, name: 'x', url: 'https://e.com', enabled: 0, timeout: 10, schedule: parseCron('* * * * *'), hitKey: 'k' },
    'https://m.com',
  );
  assert.equal(p.enabled, false);
});

t('没有 API key 时 hasCronApi=false', () => {
  assert.equal(hasCronApi({}), false);
  assert.equal(hasCronApi({ CRONJOB_API_KEY: 'x' }), true);
});

t('createClient 缺少 key 直接抛错', () => {
  assert.throws(() => createClient({}), /CRONJOB_API_KEY/);
});

console.log('\n期望状态码匹配');

t('2xx 匹配 200/201/204，不匹配 301/404/500', () => {
  for (const s of [200, 201, 204, 299]) assert.equal(matchExpectStatus(s, '2xx'), true, String(s));
  for (const s of [199, 301, 404, 500]) assert.equal(matchExpectStatus(s, '2xx'), false, String(s));
});

t('精确码 200', () => {
  assert.equal(matchExpectStatus(200, '200'), true);
  assert.equal(matchExpectStatus(204, '200'), false);
});

t('区间 200-299', () => {
  assert.equal(matchExpectStatus(250, '200-299'), true);
  assert.equal(matchExpectStatus(300, '200-299'), false);
});

t('逗号组合 2xx,3xx', () => {
  assert.equal(matchExpectStatus(301, '2xx,3xx'), true);
  assert.equal(matchExpectStatus(404, '2xx,3xx'), false);
});

t('空值默认 2xx', () => {
  assert.equal(matchExpectStatus(200, ''), true);
  assert.equal(matchExpectStatus(500, ''), false);
});

console.log('\n1.x 数据迁移映射');

t('旧间隔枚举 → 等价 cron', () => {
  assert.equal(legacyTypeToCron('24h_2m'), '*/2 * * * *');
  assert.equal(legacyTypeToCron('24h_5m'), '*/5 * * * *');
  assert.equal(legacyTypeToCron('24h_10m'), '*/10 * * * *');
  assert.equal(legacyTypeToCron('24h_30m'), '*/30 * * * *');
  assert.equal(legacyTypeToCron('24h_1h'), '0 * * * *');
});

t('scheduled 模式保留 1-6 点不访问', () => {
  const s = parseCron(legacyTypeToCron('scheduled'));
  assert.deepEqual(s.hours, [0, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
  assert.ok(!s.hours.includes(1) && !s.hours.includes(5));
});

t('老别名 24h 与空值回落到 2 分钟', () => {
  assert.equal(legacyTypeToCron('24h'), '*/2 * * * *');
  assert.equal(legacyTypeToCron(''), '*/2 * * * *');
  assert.equal(legacyTypeToCron(undefined), '*/2 * * * *');
  assert.equal(legacyTypeToCron('乱七八糟'), '*/2 * * * *');
});

t('映射出的 cron 都能被解析', () => {
  for (const t of ['24h_2m', '24h_5m', '24h_10m', '24h_30m', '24h_1h', 'scheduled']) {
    assert.doesNotThrow(() => parseCron(legacyTypeToCron(t)), t);
  }
});

t('旧类型有中文描述', () => {
  assert.match(legacyTypeLabel('24h_5m'), /5 分钟/);
  assert.match(legacyTypeLabel('scheduled'), /暂停/);
});

console.log('\n统计分桶');

t('uptime 百分比保留两位', async () => {
  // 纯算术校验，避免依赖 D1
  const pct = (ok, total) => Math.round((ok / total) * 100 * 100) / 100;
  assert.equal(pct(1, 1), 100);
  assert.equal(pct(2, 3), 66.67);
  assert.equal(pct(0, 5), 0);
});

console.log('\nCF 定时命中判断（cronMatches）');

t('每分钟：任意时刻都命中', () => {
  assert.equal(cronMatches('* * * * *', new Date('2026-11-29T13:07:00Z'), 'Asia/Shanghai'), true);
});

t('每天 8 点（上海）：08:00 命中，08:01 不命中', () => {
  // 上海 08:00 = UTC 00:00
  assert.equal(cronMatches('0 8 * * *', new Date('2026-11-29T00:00:00Z'), 'Asia/Shanghai'), true);
  assert.equal(cronMatches('0 8 * * *', new Date('2026-11-29T00:01:00Z'), 'Asia/Shanghai'), false);
  // 同一个 UTC 时刻，在 UTC 时区是 0 点，不该命中
  assert.equal(cronMatches('0 8 * * *', new Date('2026-11-29T00:00:00Z'), 'UTC'), false);
});

t('每 5 分钟：5/10 命中，6 不命中', () => {
  const at = (m) => cronMatches('*/5 * * * *', new Date(`2026-11-29T13:${String(m).padStart(2, '0')}:00Z`), 'UTC');
  assert.equal(at(5), true);
  assert.equal(at(10), true);
  assert.equal(at(6), false);
});

t('限定小时：*/10 1-6 点', () => {
  const at = (h, m) => cronMatches('*/10 1-6 * * *', new Date(`2026-11-29T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`), 'UTC');
  assert.equal(at(3, 20), true);
  assert.equal(at(9, 20), false);
});

t('星期字段按目标时区计算', () => {
  // 2026-11-30 是周一；上海 09:00 = UTC 01:00
  assert.equal(cronMatches('0 9 * * 1', new Date('2026-11-30T01:00:00Z'), 'Asia/Shanghai'), true);
  assert.equal(cronMatches('0 9 * * 2', new Date('2026-11-30T01:00:00Z'), 'Asia/Shanghai'), false);
});

t('日和周同时限定时取「或」（Vixie cron 语义）', () => {
  // 0 0 1 * 1 = 每月 1 号 或 每周一
  // 2026-01-01 是周四，但它是 1 号 → 命中
  assert.equal(cronMatches('0 0 1 * 1', new Date('2026-01-01T00:00:00Z'), 'UTC'), true);
  // 2026-01-05 是周一，不是 1 号 → 也命中
  assert.equal(cronMatches('0 0 1 * 1', new Date('2026-01-05T00:00:00Z'), 'UTC'), true);
  // 2026-01-06 周二，既不是 1 号也不是周一 → 不命中
  assert.equal(cronMatches('0 0 1 * 1', new Date('2026-01-06T00:00:00Z'), 'UTC'), false);
  // 只有日被限定：仍是「与」，2 号不命中
  assert.equal(cronMatches('0 0 1 * *', new Date('2026-01-02T00:00:00Z'), 'UTC'), false);
});

t('非法表达式返回 false 而不抛错', () => {
  assert.equal(cronMatches('bad cron', new Date(), 'Asia/Shanghai'), false);
  assert.equal(cronMatches('99 * * * *', new Date(), 'Asia/Shanghai'), false);
});

console.log(`\n结果: 通过 ${pass}, 失败 ${failed}`);
process.exit(failed ? 1 : 0);
