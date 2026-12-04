/**
 * 状态页统计数据。
 *
 * 只算「最近 N 次」这一组：成功率、平均耗时、心跳条。
 * 早期那套 h24 / d7 / d30 是互斥切片而不是累计窗口，数字对不上，
 * 已按业主决定整组删除，别再把它加回来。
 *
 * 心跳条用 D1 batch 按监控各取最近 N 条，走 idx_checks_mid_ts 索引，
 * 不再对全表做窗口函数排序。
 */

/** 状态页每张卡片显示多少个「一次检查一个」的灯 */
export const HEARTBEAT_POINTS = 40;

/** 每个监控保留多少条检查记录（必须 ≥ HEARTBEAT_POINTS，否则成功率算不满） */
export const KEEP_CHECKS_PER_MONITOR = 50;

/** D1 单次 batch 的语句数上限（保守值），超过就分批 */
const BATCH_SIZE = 50;

/**
 * @param {D1Database} db
 * @param {number[]} ids
 * @returns {Promise<Record<number, {rate:number|null, rateOk:number, rateTotal:number, rateMs:number|null, heartbeat:Array, lastChecks:Array}>>}
 */
export async function loadStats(db, ids) {
  const out = {};
  if (!ids.length) return out;

  for (const id of ids) {
    out[id] = {
      rate: null,
      rateOk: 0,
      rateTotal: 0,
      rateMs: null,
      heartbeat: [],
      lastChecks: [],
    };
  }

  // 每个监控各取最近 N 条，一次 batch 拿回来（最新在前）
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
/** 单个监控一轮最多删几批，避免异常时死循环 */
const CLEANUP_MAX_ROUNDS = 200;

/**
 * 清理检查记录：每个监控只保留最近 KEEP_CHECKS_PER_MONITOR 条。
 *
 * 按条数而不是按时间——90 天口径下，一个每分钟检查的站会堆到十几万行，
 * 而状态页只用最近 40 次，留着纯占库。
 * 按监控逐个删、分批删，走 (monitor_id, ts) 索引，不会扫全表。
 *
 * @returns {{deleted:number, rounds:number, monitors:number}}
 */
export async function cleanupChecks(db, { chunk = CLEANUP_CHUNK, maxRounds = CLEANUP_MAX_ROUNDS } = {}) {
  let deleted = 0;
  let rounds = 0;

  const { results } = await db.prepare('SELECT id FROM monitors').all();
  const monitors = results || [];

  for (const { id } of monitors) {
    for (let i = 0; i < maxRounds; i++) {
      rounds += 1;
      const res = await db
        .prepare(
          `DELETE FROM checks WHERE id IN (
             SELECT id FROM checks
              WHERE monitor_id = ?1
                AND id NOT IN (
                  SELECT id FROM checks WHERE monitor_id = ?1 ORDER BY ts DESC, id DESC LIMIT ?2
                )
              LIMIT ?3
           )`,
        )
        .bind(id, KEEP_CHECKS_PER_MONITOR, chunk)
        .run();
      const n = res.meta?.changes || 0;
      deleted += n;
      if (n < chunk) break;
    }
  }

  // 孤儿记录：监控已被删掉，但历史还留着（外键没开的时候会出现）
  for (let i = 0; i < maxRounds; i++) {
    rounds += 1;
    const res = await db
      .prepare(
        `DELETE FROM checks WHERE id IN (
           SELECT id FROM checks WHERE monitor_id NOT IN (SELECT id FROM monitors) LIMIT ?1
         )`,
      )
      .bind(chunk)
      .run();
    const n = res.meta?.changes || 0;
    deleted += n;
    if (n < chunk) break;
  }

  return { deleted, rounds, monitors: monitors.length };
}

/** 清理过期登录限流记录：撞库留下的 ip:<hash> 行不该永远躺在库里 */
export async function cleanupThrottle(db, now = Date.now(), keepMs = 7 * 24 * 3600 * 1000) {
  const res = await db
    .prepare('DELETE FROM login_throttle WHERE last_ts < ? AND key <> ?')
    .bind(now - keepMs, 'global')
    .run();
  return res.meta?.changes || 0;
}
