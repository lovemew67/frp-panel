import { first, all, run, nowRFC3339, type UserScope } from './client'

/** Mirrors the `servers` table (models/server.go). frps_urls is a JSON []string. */
export interface ServerRow {
  server_id: string
  tenant_id: number
  user_id: number
  server_ip: string | null
  config_content: ArrayBuffer | null
  connect_secret: string
  comment: string | null
  frps_urls: string | null
  created_at: string | null
  updated_at: string | null
}

export function getServerByServerId(db: D1Database, scope: UserScope, serverId: string) {
  return first<ServerRow>(
    db,
    'SELECT * FROM servers WHERE server_id = ? AND user_id = ? AND tenant_id = ? AND deleted_at IS NULL',
    serverId,
    scope.userId,
    scope.tenantId,
  )
}

export function listServers(db: D1Database, scope: UserScope) {
  return all<ServerRow>(
    db,
    'SELECT * FROM servers WHERE user_id = ? AND tenant_id = ? AND deleted_at IS NULL ORDER BY created_at DESC',
    scope.userId,
    scope.tenantId,
  )
}

/** Validate a server_id + connect_secret pair (agent auth). Ignores tenant scope. */
export function validateServerSecret(db: D1Database, serverId: string) {
  return first<ServerRow>(db, 'SELECT * FROM servers WHERE server_id = ? AND deleted_at IS NULL', serverId)
}

/** Create a server row (InitServerHandler). */
export async function createServer(
  db: D1Database,
  scope: UserScope,
  v: { serverId: string; connectSecret: string; serverIp: string; comment?: string },
): Promise<void> {
  const ts = nowRFC3339()
  await run(
    db,
    `INSERT INTO servers (server_id, tenant_id, user_id, server_ip, connect_secret, comment, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    v.serverId,
    scope.tenantId,
    scope.userId,
    v.serverIp,
    v.connectSecret,
    v.comment ?? null,
    ts,
    ts,
  )
}

/** Hard delete a server (matches the Go .Unscoped() delete). */
export async function deleteServer(db: D1Database, scope: UserScope, serverId: string): Promise<void> {
  await run(db, 'DELETE FROM servers WHERE server_id = ? AND user_id = ? AND tenant_id = ?', serverId, scope.userId, scope.tenantId)
}

/** Persist server config + addressing (UpdateFRPS write step). frpsUrls stored as JSON. */
export async function updateServerConfig(
  db: D1Database,
  scope: UserScope,
  serverId: string,
  fields: { configContent: string; serverIp?: string; frpsUrls?: string[]; comment?: string },
): Promise<void> {
  await run(
    db,
    `UPDATE servers
        SET config_content = ?,
            server_ip = COALESCE(?, server_ip),
            frps_urls = COALESCE(?, frps_urls),
            comment = COALESCE(?, comment),
            updated_at = ?
      WHERE server_id = ? AND user_id = ? AND tenant_id = ?`,
    new TextEncoder().encode(fields.configContent),
    fields.serverIp ?? null,
    fields.frpsUrls ? JSON.stringify(fields.frpsUrls) : null,
    fields.comment ?? null,
    nowRFC3339(),
    serverId,
    scope.userId,
    scope.tenantId,
  )
}
