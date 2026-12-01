/**
 * 状态页统计数据。
 * 全部用聚合 SQL 一次算完，避免每个监控项都查一遍（N+1）。
 */

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

const WINDOWS = {
  h24: DAY,
  d7: 7 * DAY,
  d30: 30 * DAY,
};

/** 状态页每张卡片显示多少个「一次检查一个」的灯 */
export const HEARTBEAT_POINTS = 40;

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
      rate: null,
      rateOk: 0,
      rateTotal: 0,
      rateMs: null,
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

  // 2) 最近 N 次检查：每次检查一个灯（不再按天合并成一个灯）
  //    用窗口函数一次取每项最近 N 条，避免 N+1 查询
  const recentRows = await db
    .prepare(
      `SELECT monitor_id, ts, ok, status, duration, error, source
         FROM (
           SELECT monitor_id, ts, ok, status, duration, error, source,
                  ROW_NUMBER() OVER (PARTITION BY monitor_id ORDER BY ts DESC) AS rn
             FROM checks
            WHERE monitor_id IN (${placeholders}) AND ts >= ?
         )
        WHERE rn <= ?
        ORDER BY monitor_id, ts ASC`,
    )
    .bind(...ids, now - WINDOWS.d30, HEARTBEAT_POINTS)
    .all();

  for (const r of recentRows.results || []) {
    const m = out[r.monitor_id];
    if (!m) continue;
    m.heartbeat.push({
      ts: r.ts,
      ok: Boolean(r.ok),
      status: r.status,
      duration: r.duration,
      error: r.error,
      source: r.source,
    });
  }

  for (const id of ids) {
    // 成功率 = 心跳条上这批（最近 N 次）检查里正常的占比，与灯的颜色完全同源
    const hb = out[id].heartbeat;
    const total = hb.length;
    const ok = hb.reduce((n, p) => n + (p.ok ? 1 : 0), 0);
    out[id].rate = total ? Math.round((ok / total) * 10000) / 100 : null;
    out[id].rateOk = ok;
    out[id].rateTotal = total;
    const sum = hb.reduce((n, p) => n + (Number(p.duration) || 0), 0);
    out[id].rateMs = total ? Math.round(sum / total) : null;
    // 展开明细用「最新在前」，最多 30 条
    out[id].lastChecks = hb.slice(-30).reverse();
  }

  return out;
}

/** 清理过期检查记录（默认保留 90 天） */
export async function cleanupChecks(db, now = Date.now(), keepMs = 90 * DAY) {
  await db.prepare('DELETE FROM checks WHERE ts < ?').bind(now - keepMs).run();
}
