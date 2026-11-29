/**
 * 状态页统计数据。
 * 全部用聚合 SQL 一次算完，避免每个监控项都查一遍（N+1）。
 */

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const TZ_OFFSET = 8 * HOUR; // 心跳按香港/北京时间切天

const WINDOWS = {
  h24: DAY,
  d7: 7 * DAY,
  d30: 30 * DAY,
};

/** 本地日序号（用于按天分桶） */
function localDay(ts) {
  return Math.floor((ts + TZ_OFFSET) / DAY);
}

/**
 * @param {D1Database} db
 * @param {number[]} ids
 * @param {number} now
 * @returns {Promise<Record<number, {uptime:{h24:number|null,d7:number|null,d30:number|null}, avgMs:{h24:number|null,d7:number|null,d30:number|null}, total:{h24:number,d7:number,d30:number}, heartbeat:Array, lastChecks:Array}>>}
 */
export async function loadStats(db, ids, now = Date.now()) {
  const out = {};
  if (!ids.length) return out;

  for (const id of ids) {
    out[id] = {
      uptime: { h24: null, d7: null, d30: null },
      avgMs: { h24: null, d7: null, d30: null },
      total: { h24: 0, d7: 0, d30: 0 },
      heartbeat: [],
      lastChecks: [],
    };
  }

  const placeholders = ids.map(() => '?').join(',');

  // 1) 三个窗口的 uptime / 平均耗时
  const windowRows = await db
    .prepare(
      `SELECT monitor_id,
              CASE
                WHEN ts >= ? THEN 'h24'
                WHEN ts >= ? THEN 'd7'
                ELSE 'd30'
              END AS bucket,
              COUNT(*) AS total,
              SUM(ok) AS ok,
              AVG(duration) AS avg
         FROM checks
        WHERE monitor_id IN (${placeholders}) AND ts >= ?
        GROUP BY monitor_id, bucket`,
    )
    .bind(now - WINDOWS.h24, now - WINDOWS.d7, ...ids, now - WINDOWS.d30)
    .all();

  for (const r of windowRows.results || []) {
    const m = out[r.monitor_id];
    if (!m) continue;
    const pct = r.total ? (r.ok / r.total) * 100 : null;
    m.uptime[r.bucket] = pct === null ? null : Math.round(pct * 100) / 100;
    m.avgMs[r.bucket] = r.avg === null ? null : Math.round(r.avg);
    m.total[r.bucket] = r.total;
  }

  // 2) 30 天心跳（按天分桶）
  const hbRows = await db
    .prepare(
      `SELECT monitor_id, ts, ok, duration
         FROM checks
        WHERE monitor_id IN (${placeholders}) AND ts >= ?
        ORDER BY ts ASC`,
    )
    .bind(...ids, now - WINDOWS.d30)
    .all();

  const buckets = new Map(); // `${mid}:${day}` -> {ok,total,sum}
  for (const r of hbRows.results || []) {
    const key = `${r.monitor_id}:${localDay(r.ts)}`;
    let b = buckets.get(key);
    if (!b) {
      b = { ok: 0, total: 0, sum: 0 };
      buckets.set(key, b);
    }
    b.total += 1;
    b.ok += r.ok ? 1 : 0;
    b.sum += r.duration || 0;
  }

  const todayDay = localDay(now);
  for (const id of ids) {
    const arr = [];
    for (let i = 29; i >= 0; i--) {
      const day = todayDay - i;
      const b = buckets.get(`${id}:${day}`);
      arr.push({
        day,
        total: b?.total || 0,
        ok: b?.ok || 0,
        avgMs: b?.total ? Math.round(b.sum / b.total) : null,
      });
    }
    out[id].heartbeat = arr;
  }

  // 3) 最近若干次检查（每项取最近 30 条，用于展开明细）
  const recentRows = await db
    .prepare(
      `SELECT monitor_id, ts, ok, status, duration, error, source
         FROM checks
        WHERE monitor_id IN (${placeholders}) AND ts >= ?
        ORDER BY ts DESC
        LIMIT 600`,
    )
    .bind(...ids, now - WINDOWS.d30)
    .all();

  for (const r of recentRows.results || []) {
    const m = out[r.monitor_id];
    if (!m || m.lastChecks.length >= 30) continue;
    m.lastChecks.push({
      ts: r.ts,
      ok: Boolean(r.ok),
      status: r.status,
      duration: r.duration,
      error: r.error,
      source: r.source,
    });
  }

  return out;
}

/** 清理过期检查记录（默认保留 90 天） */
export async function cleanupChecks(db, now = Date.now(), keepMs = 90 * DAY) {
  await db.prepare('DELETE FROM checks WHERE ts < ?').bind(now - keepMs).run();
}
