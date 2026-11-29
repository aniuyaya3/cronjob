/**
 * 纯逻辑单测：node test/unit.mjs
 * 覆盖调度时段判断、间隔表、时间格式化（不依赖 D1 / 网络）
 */
import assert from 'node:assert/strict';
import { __testing } from '../src/index.js';

const { withinSchedule, nextSixAm, normalizeType, INTERVAL_MS, hkString, hkHour } = __testing;

let pass = 0;
const t = (name, fn) => {
  fn();
  pass++;
  console.log(`  ✓ ${name}`);
};

// 构造某个香港时间点的时间戳
const hkTs = (h, m = 0) => {
  const d = new Date(Date.UTC(2026, 10, 29, h - 8, m, 0));
  return d.getTime();
};

t('24h 类型任何时候都访问', () => {
  for (const h of [0, 1, 3, 5, 6, 23]) {
    assert.equal(withinSchedule('24h_2m', hkTs(h)), true);
  }
});

t('scheduled 在 01:00-05:59 暂停', () => {
  assert.equal(withinSchedule('scheduled', hkTs(0, 59)), true);
  assert.equal(withinSchedule('scheduled', hkTs(1, 0)), false);
  assert.equal(withinSchedule('scheduled', hkTs(5, 59)), false);
  assert.equal(withinSchedule('scheduled', hkTs(6, 0)), true);
  assert.equal(withinSchedule('scheduled', hkTs(23, 0)), true);
});

t('暂停时段 nextSixAm 指向当天 06:00', () => {
  const now = hkTs(2, 30);
  assert.equal(hkString(nextSixAm(now)), '2026-11-29 06:00:00');
});

t('已过 06:00 时 nextSixAm 指向次日', () => {
  const now = hkTs(7, 0);
  assert.equal(hkString(nextSixAm(now)), '2026-11-30 06:00:00');
});

t('旧 type 24h 归一化为 24h_2m', () => {
  assert.equal(normalizeType('24h'), '24h_2m');
  assert.equal(normalizeType('scheduled'), 'scheduled');
});

t('间隔表与原 node-cron 表达式一致', () => {
  assert.equal(INTERVAL_MS['24h_2m'], 120000);
  assert.equal(INTERVAL_MS['24h_5m'], 300000);
  assert.equal(INTERVAL_MS['24h_10m'], 600000);
  assert.equal(INTERVAL_MS['24h_30m'], 1800000);
  assert.equal(INTERVAL_MS['24h_1h'], 3600000);
  assert.equal(INTERVAL_MS.scheduled, 120000);
});

t('hkString 输出前端期望的格式', () => {
  assert.match(hkString(hkTs(19, 18)), /^2026-11-29 19:18:00$/);
  assert.equal(hkHour(hkTs(19, 18)), 19);
});

console.log(`\n结果: ${pass} 项通过`);
