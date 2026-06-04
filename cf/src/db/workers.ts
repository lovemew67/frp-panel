import { all, first, run, nowRFC3339, type UserScope } from './client'
import type { ClientRow } from './clients'

/** workers table (models/worker.go). socket is a JSON pb.Socket. code can be large. */
export interface WorkerRow {
  id: string
  name: string | null
  user_id: number | null
  tenant_id: number | null
  socket: string | null
  code_entry: string | null
  code: string | null
  config_template: string | null
}

export function listWorkers(
  db: D1Database,
  scope: UserScope,
  opts: { page?: number; pageSize?: number; keyword?: string },
) {
  const page = Math.max(1, opts.page ?? 1)
  const pageSize = opts.pageSize ?? 10
  const kw = `%${opts.keyword ?? ''}%`
  return all<WorkerRow>(
    db,
    `SELECT * FROM workers
       WHERE user_id = ? AND tenant_id = ? AND deleted_at IS NULL
         AND (? = '%%' OR name LIKE ?)
       ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    scope.userId,
    scope.tenantId,
    kw,
    kw,
    pageSize,
    (page - 1) * pageSize,
  )
}

export function countWorkers(db: D1Database, scope: UserScope) {
  return first<{ n: number }>(
    db,
    'SELECT COUNT(*) AS n FROM workers WHERE user_id = ? AND tenant_id = ? AND deleted_at IS NULL',
    scope.userId,
    scope.tenantId,
  )
}

export function getWorker(db: D1Database, scope: UserScope, workerId: string) {
  return first<WorkerRow>(
    db,
    'SELECT * FROM workers WHERE id = ? AND user_id = ? AND tenant_id = ? AND deleted_at IS NULL',
    workerId,
    scope.userId,
    scope.tenantId,
  )
}

/** Clients this worker is deployed to (many2many worker_clients). */
export function getWorkerClients(db: D1Database, workerId: string) {
  return all<ClientRow>(
    db,
    `SELECT c.* FROM clients c
       JOIN worker_clients wc ON wc.client_client_id = c.client_id
      WHERE wc.worker_id = ? AND c.deleted_at IS NULL`,
    workerId,
  )
}

/** Workers deployed to a client (AdminListWorkersByClientID — agent-authed, no user scope). */
export function workersByClientId(db: D1Database, clientId: string) {
  return all<WorkerRow>(
    db,
    `SELECT w.* FROM workers w
       JOIN worker_clients wc ON wc.worker_id = w.id
      WHERE wc.client_client_id = ? AND w.deleted_at IS NULL`,
    clientId,
  )
}

export async function getWorkerClientIds(db: D1Database, workerId: string): Promise<string[]> {
  const rows = await all<{ client_client_id: string }>(db, 'SELECT client_client_id FROM worker_clients WHERE worker_id = ?', workerId)
  return rows.map((r) => r.client_client_id)
}

// ── writes (Phase 2) ──
export async function insertWorker(
  db: D1Database,
  scope: UserScope,
  w: { id: string; name: string; code: string; codeEntry: string; configTemplate: string; socket: string | null },
): Promise<void> {
  const ts = nowRFC3339()
  await run(
    db,
    `INSERT INTO workers (id, name, user_id, tenant_id, socket, code_entry, code, config_template, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    w.id,
    w.name,
    scope.userId,
    scope.tenantId,
    w.socket,
    w.codeEntry,
    w.code,
    w.configTemplate,
    ts,
    ts,
  )
}

export async function updateWorkerRow(
  db: D1Database,
  scope: UserScope,
  id: string,
  fields: { name?: string; code?: string; configTemplate?: string },
): Promise<void> {
  await run(
    db,
    `UPDATE workers SET name = COALESCE(?, name), code = COALESCE(?, code),
        config_template = COALESCE(?, config_template), updated_at = ?
      WHERE id = ? AND user_id = ? AND tenant_id = ?`,
    fields.name || null,
    fields.code || null,
    fields.configTemplate || null,
    nowRFC3339(),
    id,
    scope.userId,
    scope.tenantId,
  )
}

export async function deleteWorkerRow(db: D1Database, scope: UserScope, id: string): Promise<void> {
  await run(db, 'DELETE FROM worker_clients WHERE worker_id = ?', id)
  await run(db, 'DELETE FROM workers WHERE id = ? AND user_id = ? AND tenant_id = ?', id, scope.userId, scope.tenantId)
}

export async function setWorkerClients(db: D1Database, workerId: string, clientIds: string[]): Promise<void> {
  await run(db, 'DELETE FROM worker_clients WHERE worker_id = ?', workerId)
  for (const cid of clientIds) {
    await run(db, 'INSERT OR IGNORE INTO worker_clients (worker_id, client_client_id) VALUES (?, ?)', workerId, cid)
  }
}
