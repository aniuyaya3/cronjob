/**
 * 状态页统计数据。
 *
 * 聚合查询一次算完，避免 N+1；心跳条用 D1 batch 按监控各取最近 N 条，
 * 走 idx_checks_mid_ts 索引，不再对 30 天的全表做窗口函数排序。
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

/** D1 单次 batch 的语句数上限（保守值），超过就分批 */
const BATCH_SIZE = 50;

/**
 * @param {D1Database} db
 * @param {number[]} ids
 * @param {number} now
 * @returns {Promise<Record<number, {uptime:{h24:number|null,d7:number|null,d30:number|null}, avgMs:{h24:number|null,d7:number|null,d30:number|null}, total:{h24:number,d7:number,d30:number}, rate:number|null, heartbeat:Array, lastChecks:Array}>>}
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

  // 1) 三个窗口的 uptime / 平均耗时（索引范围扫描 + 聚合）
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

  // 2) 最近 N 次检查：每个监控各取最近 N 条，一次 batch 拿回来（最新在前）
  const stmt = db.prepare(
    'SELECT ts, ok, status, duration, error, source FROM checks WHERE monitor_id = ? ORDER BY ts DESC LIMIT ?',
  );

  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const chunk = ids.slice(i, i + BATCH_SIZE);
    const res = await db.batch(chunk.map((id) => stmt.bind(id, HEARTBEAT_POINTS)));
    chunk.forEach((id, idx) => {
      const rows = (res[idx]?.results || []).slice().reverse(); // 转成时间正序，灯从旧到新
      for (const r of rows) {
        out[id].heartbeat.push({
          ts: r.ts,
          ok: Boolean(r.ok),
          status: r.status,
          duration: r.duration,
          error: r.error,
          source: r.source,
        });
      }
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

/** 单批删除多少行：太大容易撞 D1 单语句超时，太小又删不完 */
const CLEANUP_CHUNK = 5000;
/** 一轮清理最多删多少批，避免异常时死循环 */
const CLEANUP_MAX_ROUNDS = 200;

/**
 * 清理过期检查记录（默认保留 90 天）。
 * 分批删：一条无 LIMIT 的 DELETE 在几十万行时会超时，失败就整晚不清理。
 * @returns {{deleted:number, rounds:number}}
 */
export async function cleanupChecks(db, now = Date.now(), keepMs = 90 * DAY) {
  const cutoff = now - keepMs;
  let deleted = 0;
  let rounds = 0;

  while (rounds < CLEANUP_MAX_ROUNDS) {
    rounds += 1;
    const res = await db
      .prepare('DELETE FROM checks WHERE id IN (SELECT id FROM checks WHERE ts < ? LIMIT ?)')
      .bind(cutoff, CLEANUP_CHUNK)
      .run();
    const n = res.meta?.changes || 0;
    deleted += n;
    if (n < CLEANUP_CHUNK) break;
  }

  return { deleted, rounds };
}

/** 清理过期登录限流记录：撞库留下的 ip:<hash> 行不该永远躺在库里 */
export async function cleanupThrottle(db, now = Date.now(), keepMs = 7 * DAY) {
  const res = await db
    .prepare('DELETE FROM login_throttle WHERE last_ts < ? AND key <> ?')
    .bind(now - keepMs, 'global')
    .run();
  return res.meta?.changes || 0;
}
