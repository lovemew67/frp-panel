import type { Env } from './env'
import { nowRFC3339 } from './db/client'

/**
 * Daily proxy-stats rollup. Replaces the gocron "0 0 3 * * *" CollectDailyStats
 * (biz/master/proxy + services/dao/proxy.go AdminMSaveTodyStats). Snapshots the
 * current per-proxy day counters into history_proxy_stats.
 *
 * The Go version batched with CreateInBatches(100) inside a tx and used
 * SELECT ... FOR UPDATE; on D1 we use a single INSERT..SELECT (D1 serializes writes).
 */
export async function collectDailyStats(env: Env): Promise<void> {
  const ts = nowRFC3339()
  await env.DB.prepare(
    `INSERT INTO history_proxy_stats
        (created_at, updated_at, proxy_id, server_id, client_id, origin_client_id,
         name, type, user_id, tenant_id, traffic_in, traffic_out)
     SELECT ?, ?, proxy_id, server_id, client_id, origin_client_id,
            name, type, user_id, tenant_id, today_traffic_in, today_traffic_out
     FROM proxy_stats
     WHERE deleted_at IS NULL`,
  )
    .bind(ts, ts)
    .run()

  // Reset today's counters into history totals (mirrors the Go rollover).
  await env.DB.prepare(
    `UPDATE proxy_stats
        SET history_traffic_in  = COALESCE(history_traffic_in, 0)  + COALESCE(today_traffic_in, 0),
            history_traffic_out = COALESCE(history_traffic_out, 0) + COALESCE(today_traffic_out, 0),
            today_traffic_in = 0, today_traffic_out = 0, updated_at = ?
      WHERE deleted_at IS NULL`,
  )
    .bind(ts)
    .run()
}
