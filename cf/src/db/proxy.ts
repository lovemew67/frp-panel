import { all, first, run, nowRFC3339, type UserScope } from './client'

/** proxy_config table (models/proxy_config.go). content is a BLOB (TypedProxyConfig JSON). */
export interface ProxyConfigRow {
  id: number
  server_id: string | null
  client_id: string | null
  name: string | null
  type: string | null
  user_id: number | null
  tenant_id: number | null
  origin_client_id: string | null
  content: ArrayBuffer | null
  stopped: number | null
  worker_id: string | null
}

/** proxy_stats table (models/proxy_stats.go). */
export interface ProxyStatsRow {
  proxy_id: number
  server_id: string | null
  client_id: string | null
  origin_client_id: string | null
  name: string | null
  type: string | null
  user_id: number | null
  tenant_id: number | null
  today_traffic_in: number | null
  today_traffic_out: number | null
  history_traffic_in: number | null
  history_traffic_out: number | null
  updated_at: string | null
}

export function listProxyConfigs(
  db: D1Database,
  scope: UserScope,
  opts: { page?: number; pageSize?: number; keyword?: string; clientId?: string; serverId?: string },
) {
  const page = Math.max(1, opts.page ?? 1)
  const pageSize = opts.pageSize ?? 10
  const kw = `%${opts.keyword ?? ''}%`
  return all<ProxyConfigRow>(
    db,
    `SELECT * FROM proxy_config
       WHERE user_id = ? AND tenant_id = ? AND deleted_at IS NULL
         AND (? = '' OR client_id = ? OR origin_client_id = ?)
         AND (? = '' OR server_id = ?)
         AND (? = '%%' OR name LIKE ?)
       ORDER BY id DESC LIMIT ? OFFSET ?`,
    scope.userId,
    scope.tenantId,
    opts.clientId ?? '',
    opts.clientId ?? '',
    opts.clientId ?? '',
    opts.serverId ?? '',
    opts.serverId ?? '',
    kw,
    kw,
    pageSize,
    (page - 1) * pageSize,
  )
}

export function countProxyConfigs(db: D1Database, scope: UserScope, clientId?: string, serverId?: string) {
  return first<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM proxy_config
       WHERE user_id = ? AND tenant_id = ? AND deleted_at IS NULL
         AND (? = '' OR client_id = ? OR origin_client_id = ?) AND (? = '' OR server_id = ?)`,
    scope.userId,
    scope.tenantId,
    clientId ?? '',
    clientId ?? '',
    clientId ?? '',
    serverId ?? '',
    serverId ?? '',
  )
}

export function getProxyConfig(db: D1Database, scope: UserScope, clientId: string, serverId: string, name: string) {
  return first<ProxyConfigRow>(
    db,
    `SELECT * FROM proxy_config
       WHERE user_id = ? AND tenant_id = ? AND deleted_at IS NULL
         AND (client_id = ? OR origin_client_id = ?) AND server_id = ? AND name = ?`,
    scope.userId,
    scope.tenantId,
    clientId,
    clientId,
    serverId,
    name,
  )
}

export function proxyStatsByClient(db: D1Database, scope: UserScope, clientId: string) {
  return all<ProxyStatsRow>(
    db,
    `SELECT * FROM proxy_stats
       WHERE (client_id = ? OR origin_client_id = ?) AND tenant_id = ? AND (user_id = ? OR user_id = 0) AND deleted_at IS NULL`,
    clientId,
    clientId,
    scope.tenantId,
    scope.userId,
  )
}

export function proxyStatsByServer(db: D1Database, scope: UserScope, serverId: string) {
  return all<ProxyStatsRow>(
    db,
    `SELECT * FROM proxy_stats
       WHERE server_id = ? AND tenant_id = ? AND (user_id = ? OR user_id = 0) AND deleted_at IS NULL`,
    serverId,
    scope.tenantId,
    scope.userId,
  )
}

// ── writes (Phase 2) ──
// In Go the proxy_config rows are decomposed from the client config by
// RebuildProxyConfigFromClient; here we maintain the row directly so list_configs
// stays consistent (equivalent observable state). See docs/cf/01 §10.

export function getProxyConfigRow(db: D1Database, scope: UserScope, clientId: string, serverId: string, name: string) {
  return first<ProxyConfigRow>(
    db,
    `SELECT * FROM proxy_config WHERE (client_id = ? OR origin_client_id = ?) AND server_id = ? AND name = ?
       AND user_id = ? AND tenant_id = ? AND deleted_at IS NULL`,
    clientId,
    clientId,
    serverId,
    name,
    scope.userId,
    scope.tenantId,
  )
}

export async function upsertProxyConfig(
  db: D1Database,
  scope: UserScope,
  v: { clientId: string; serverId: string; name: string; type: string; content: string; originClientId: string; stopped: boolean; workerId?: string },
): Promise<void> {
  const existing = await getProxyConfigRow(db, scope, v.clientId, v.serverId, v.name)
  const blob = new TextEncoder().encode(v.content)
  const ts = nowRFC3339()
  if (existing) {
    await run(
      db,
      'UPDATE proxy_config SET type = ?, content = ?, stopped = ?, worker_id = COALESCE(?, worker_id), updated_at = ? WHERE id = ?',
      v.type,
      blob,
      v.stopped ? 1 : 0,
      v.workerId ?? null,
      ts,
      existing.id,
    )
  } else {
    await run(
      db,
      `INSERT INTO proxy_config
         (created_at, updated_at, server_id, client_id, name, type, user_id, tenant_id, origin_client_id, content, stopped, worker_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ts,
      ts,
      v.serverId,
      v.clientId,
      v.name,
      v.type,
      scope.userId,
      scope.tenantId,
      v.originClientId,
      blob,
      v.stopped ? 1 : 0,
      v.workerId ?? null,
    )
  }
}

/** Ingress proxy configs created for a worker (GetProxyConfigsByWorkerId). */
export function getProxyConfigsByWorkerId(db: D1Database, scope: UserScope, workerId: string) {
  return all<ProxyConfigRow>(
    db,
    'SELECT * FROM proxy_config WHERE worker_id = ? AND user_id = ? AND tenant_id = ? AND deleted_at IS NULL',
    workerId,
    scope.userId,
    scope.tenantId,
  )
}

function isSameDay(a: Date, b: Date): boolean {
  return a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth() && a.getUTCDate() === b.getUTCDate()
}

interface ProxyInfoInput {
  name?: string
  type?: string
  todayTrafficIn?: number | string
  todayTrafficOut?: number | string
  firstSync?: boolean
}

/**
 * Persist pushed proxy traffic into proxy_stats (dao AdminUpdateProxyStats). Strips the
 * `<username>.` prefix from proxy names, links each to the owning client (by scanning the
 * server's clients' configs), upserts by name, and rolls today→history on day-change or
 * firstSync. Only proxies that belong to a client of this server are persisted.
 */
export async function applyProxyStats(
  db: D1Database,
  server: { server_id: string; user_id: number; tenant_id: number },
  username: string,
  infos: ProxyInfoInput[],
): Promise<void> {
  // 1. proxy-name -> owning client, from the server's clients' configs.
  const clients = await all<{ client_id: string; origin_client_id: string | null; config_content: ArrayBuffer | null }>(
    db,
    'SELECT client_id, origin_client_id, config_content FROM clients WHERE user_id = ? AND server_id = ? AND deleted_at IS NULL',
    server.user_id,
    server.server_id,
  )
  const owner = new Map<string, { clientId: string; originClientId: string }>()
  for (const cli of clients) {
    let proxies: Array<{ name?: string }> = []
    try {
      const cfg = JSON.parse(new TextDecoder().decode(new Uint8Array(cli.config_content ?? new ArrayBuffer(0)))) as { proxies?: Array<{ name?: string }> }
      proxies = cfg.proxies ?? []
    } catch {
      proxies = []
    }
    for (const p of proxies) if (p.name) owner.set(p.name, { clientId: cli.client_id, originClientId: cli.origin_client_id ?? '' })
  }

  // 2. existing stats for this (server,user), keyed by name.
  const existing = await all<ProxyStatsRow>(
    db,
    'SELECT * FROM proxy_stats WHERE server_id = ? AND user_id = ? AND deleted_at IS NULL',
    server.server_id,
    server.user_id,
  )
  const oldByName = new Map(existing.map((r) => [r.name ?? '', r]))

  const ts = nowRFC3339()
  const today = new Date()
  for (const info of infos) {
    if (!info.name) continue
    const name = info.name.startsWith(username + '.') ? info.name.slice(username.length + 1) : info.name
    const own = owner.get(name)
    if (!own) continue
    const todayIn = Number(info.todayTrafficIn ?? 0)
    const todayOut = Number(info.todayTrafficOut ?? 0)
    const old = oldByName.get(name)
    let histIn = old?.history_traffic_in ?? 0
    let histOut = old?.history_traffic_out ?? 0
    if (old) {
      const sameDay = old.updated_at ? isSameDay(new Date(old.updated_at), today) : false
      if (!sameDay || info.firstSync) {
        histIn += old.today_traffic_in ?? 0
        histOut += old.today_traffic_out ?? 0
      }
      await run(
        db,
        `UPDATE proxy_stats SET type=?, client_id=?, origin_client_id=?, today_traffic_in=?, today_traffic_out=?,
            history_traffic_in=?, history_traffic_out=?, updated_at=? WHERE proxy_id=?`,
        info.type ?? '',
        own.clientId,
        own.originClientId,
        todayIn,
        todayOut,
        histIn,
        histOut,
        ts,
        old.proxy_id,
      )
    } else {
      await run(
        db,
        `INSERT INTO proxy_stats
           (server_id, client_id, origin_client_id, name, type, user_id, tenant_id,
            today_traffic_in, today_traffic_out, history_traffic_in, history_traffic_out, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        server.server_id,
        own.clientId,
        own.originClientId,
        name,
        info.type ?? '',
        server.user_id,
        server.tenant_id,
        todayIn,
        todayOut,
        histIn,
        histOut,
        ts,
        ts,
      )
    }
  }
}

export async function deleteProxyConfigByName(db: D1Database, scope: UserScope, clientId: string, name: string): Promise<void> {
  await run(
    db,
    'DELETE FROM proxy_config WHERE client_id = ? AND name = ? AND user_id = ? AND tenant_id = ?',
    clientId,
    name,
    scope.userId,
    scope.tenantId,
  )
}
