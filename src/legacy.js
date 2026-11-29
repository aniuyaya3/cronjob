/**
 * 1.x（自动访问器）→ 2.x（监控）的数据迁移
 *
 * 旧版把配置存在 urls 表里，type 是固定的间隔枚举；
 * 新版用 monitors + cron 表达式。这里做一次映射，让老用户不用重新录一遍。
 */

/** 旧 type → 等价的 cron 表达式 */
export const LEGACY_TYPE_CRON = {
  '24h_2m': '*/2 * * * *',
  '24h_5m': '*/5 * * * *',
  '24h_10m': '*/10 * * * *',
  '24h_30m': '*/30 * * * *',
  '24h_1h': '0 * * * *',
  // 旧逻辑：每 2 分钟一次，01:00-05:59 暂停 → 只在 0 点和 6-23 点跑
  scheduled: '*/2 0,6-23 * * *',
};

/** 旧库里出现过的别名（早期版本 type 就是 '24h'） */
const ALIASES = { '24h': '24h_2m', '': '24h_2m' };

export function legacyTypeToCron(type) {
  const raw = String(type ?? '').trim();
  const key = ALIASES[raw] ?? raw;
  return LEGACY_TYPE_CRON[key] || LEGACY_TYPE_CRON['24h_2m'];
}

export function legacyTypeLabel(type) {
  const raw = String(type ?? '').trim();
  const key = ALIASES[raw] ?? raw;
  return (
    {
      '24h_2m': '每 2 分钟',
      '24h_5m': '每 5 分钟',
      '24h_10m': '每 10 分钟',
      '24h_30m': '每 30 分钟',
      '24h_1h': '每小时',
      scheduled: '每 2 分钟（1:00-6:00 暂停）',
    }[key] || raw
  );
}

/** urls 表还在不在（老库才有） */
export async function legacyTableExists(db) {
  const row = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'urls'")
    .first();
  return Boolean(row);
}

/** 读旧记录，转成新监控项的候选（不做任何写入） */
export async function readLegacyUrls(db) {
  if (!(await legacyTableExists(db))) return [];
  const { results } = await db
    .prepare('SELECT id, url, name, type, active FROM urls ORDER BY id')
    .all();
  return (results || []).map((r) => ({
    legacyId: r.id,
    name: String(r.name || '').trim() || r.url,
    url: String(r.url || '').trim(),
    cron: legacyTypeToCron(r.type),
    legacyType: r.type,
    legacyTypeText: legacyTypeLabel(r.type),
    enabled: r.active ? true : false,
  }));
}
