import { first, all, run, nowRFC3339, type UserScope } from './client'

/** Mirrors the `clients` table (models/client.go). config_content is a BLOB (frp ClientConfig JSON). */
export interface ClientRow {
  client_id: string
  server_id: string | null
  tenant_id: number
  user_id: number
  config_content: ArrayBuffer | null
  connect_secret: string
  stopped: number | null
  comment: string | null
  is_shadow: number | null
  origin_client_id: string | null
  frps_url: string | null
  ephemeral: number | null
  last_seen_at: string | null
  created_at: string | null
  updated_at: string | null
}

/**
 * normalClientFilter (services/dao/client.go:387): exclude shadow children, and
 * exclude stale ephemeral clients (last seen > 5min ago). Relies on SQLite
 * NULL/LENGTH semantics — replicated verbatim.
 */
const NORMAL_FILTER = `
  (origin_client_id IS NULL OR is_shadow = 1 OR LENGTH(origin_client_id) = 0)
  AND (ephemeral IS NULL OR ephemeral = 0
       OR (ephemeral = 1 AND last_seen_at > ?))
`

export function getClientByClientId(db: D1Database, scope: UserScope, clientId: string) {
  return first<ClientRow>(
    db,
    'SELECT * FROM clients WHERE client_id = ? AND user_id = ? AND tenant_id = ? AND deleted_at IS NULL',
    clientId,
    scope.userId,
    scope.tenantId,
  )
}

export function listClients(db: D1Database, scope: UserScope, page = 1, pageSize = 10, keyword = '') {
  const staleCutoff = new Date(Date.now() - 5 * 60 * 1000).toISOString()
  const offset = (Math.max(1, page) - 1) * pageSize
  const kw = `%${keyword}%`
  return all<ClientRow>(
    db,
    `SELECT * FROM clients
       WHERE user_id = ? AND tenant_id = ? AND deleted_at IS NULL
         AND ${NORMAL_FILTER}
         AND (? = '%%' OR client_id LIKE ? OR comment LIKE ?)
       ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    scope.userId,
    scope.tenantId,
    staleCutoff,
    kw,
    kw,
    kw,
    pageSize,
    offset,
  )
}

/** COUNT(*) over the same filter as listClients (for true pagination totals). */
export async function countClients(db: D1Database, scope: UserScope, keyword = ''): Promise<number> {
  const staleCutoff = new Date(Date.now() - 5 * 60 * 1000).toISOString()
  const kw = `%${keyword}%`
  const r = await first<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM clients
       WHERE user_id = ? AND tenant_id = ? AND deleted_at IS NULL
         AND ${NORMAL_FILTER}
         AND (? = '%%' OR client_id LIKE ? OR comment LIKE ?)`,
    scope.userId,
    scope.tenantId,
    staleCutoff,
    kw,
    kw,
    kw,
  )
  return r?.n ?? 0
}

/** Validate a client_id + connect_secret pair (agent auth). Ignores tenant scope. */
export function validateClientSecret(db: D1Database, clientId: string) {
  return first<ClientRow>(db, 'SELECT * FROM clients WHERE client_id = ? AND deleted_at IS NULL', clientId)
}

export async function setStopped(db: D1Database, scope: UserScope, clientId: string, stopped: boolean): Promise<void> {
  await run(
    db,
    'UPDATE clients SET stopped = ?, updated_at = ? WHERE client_id = ? AND user_id = ? AND tenant_id = ?',
    stopped ? 1 : 0,
    nowRFC3339(),
    clientId,
    scope.userId,
    scope.tenantId,
  )
}

export async function touchLastSeen(db: D1Database, clientId: string): Promise<void> {
  await run(db, 'UPDATE clients SET last_seen_at = ? WHERE client_id = ?', nowRFC3339(), clientId)
}

// ── shadow clients (multi-server) ──
// A normal client assigned to a server becomes a "shadow parent" (is_shadow=1, no
// config); each server gets a child `<originId>@<n>` holding that server's config.
// The agent connects as the origin and runs an frpc per child. See biz/master/client/helper.go.

/** The child client for (originId, serverId), if any. */
export function getChildClient(db: D1Database, scope: UserScope, originId: string, serverId: string) {
  return first<ClientRow>(
    db,
    `SELECT * FROM clients WHERE origin_client_id = ? AND server_id = ?
       AND (is_shadow IS NULL OR is_shadow = 0) AND user_id = ? AND tenant_id = ? AND deleted_at IS NULL`,
    originId,
    serverId,
    scope.userId,
    scope.tenantId,
  )
}

export async function countClientsByOrigin(db: D1Database, scope: UserScope, originId: string): Promise<number> {
  const r = await first<{ n: number }>(
    db,
    'SELECT COUNT(*) AS n FROM clients WHERE origin_client_id = ? AND user_id = ? AND tenant_id = ? AND deleted_at IS NULL',
    originId,
    scope.userId,
    scope.tenantId,
  )
  return r?.n ?? 0
}

export async function createChildClient(
  db: D1Database,
  scope: UserScope,
  v: { childId: string; serverId: string; originId: string; connectSecret: string },
): Promise<void> {
  const ts = nowRFC3339()
  await run(
    db,
    `INSERT INTO clients (client_id, server_id, tenant_id, user_id, connect_secret, origin_client_id, is_shadow, stopped, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
    v.childId,
    v.serverId,
    scope.tenantId,
    scope.userId,
    v.connectSecret,
    v.originId,
    ts,
    ts,
  )
}

/** Child client ids of a shadow parent (so the origin agent runs an frpc per child). */
export async function childClientIds(db: D1Database, clientId: string): Promise<string[]> {
  const rows = await all<{ client_id: string }>(db, 'SELECT client_id FROM clients WHERE origin_client_id = ? AND deleted_at IS NULL', clientId)
  return rows.map((r) => r.client_id)
}

/** Convert a normal client into a shadow parent (clears its config + proxies). */
export async function makeClientShadow(db: D1Database, scope: UserScope, clientId: string): Promise<void> {
  await run(
    db,
    "UPDATE clients SET is_shadow = 1, config_content = NULL, server_id = '', updated_at = ? WHERE client_id = ? AND user_id = ? AND tenant_id = ?",
    nowRFC3339(),
    clientId,
    scope.userId,
    scope.tenantId,
  )
  await run(db, 'DELETE FROM proxy_config WHERE client_id = ? AND user_id = ? AND tenant_id = ?', clientId, scope.userId, scope.tenantId)
}

/** Persist a rebuilt client config + server association (UpdateFrpcHander write step). */
export async function updateClientConfig(
  db: D1Database,
  scope: UserScope,
  clientId: string,
  fields: { configContent: string; serverId: string; comment?: string; frpsUrl?: string },
): Promise<void> {
  await run(
    db,
    `UPDATE clients
        SET config_content = ?, server_id = ?,
            comment = COALESCE(?, comment), frps_url = COALESCE(?, frps_url), updated_at = ?
      WHERE client_id = ? AND user_id = ? AND tenant_id = ?`,
    new TextEncoder().encode(fields.configContent),
    fields.serverId,
    fields.comment ?? null,
    fields.frpsUrl ?? null,
    nowRFC3339(),
    clientId,
    scope.userId,
    scope.tenantId,
  )
}
