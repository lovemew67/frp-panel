/**
 * Thin D1 access layer. Replaces GORM. Two cross-cutting rules from the Go DAO
 * (services/dao/*) are centralized here:
 *   1. soft-delete reads: append "deleted_at IS NULL" (Go mutations hard-delete).
 *   2. multi-tenant scoping: WHERE user_id = ? AND tenant_id = ? (no DB-level RLS).
 * See docs/cf/01 §5.
 */
export type Row = Record<string, unknown>

/**
 * DECIDED (option A): `user_id` is the SOLE isolation key. `tenant_id` is a vestigial
 * constant-0 column — kept on every row + in the wire shape (common.User.TenantID) for
 * parity, and still ANDed into queries as `tenant_id = 0` (a harmless always-true
 * filter), but it carries no isolation meaning. We are NOT building tenant provisioning
 * (option B). The `tenant_id = ?` conditions are left in place intentionally — removing
 * them is zero-behaviour churn on security-critical queries.
 */
export interface UserScope {
  userId: number
  tenantId: number // always 0; see note above
}

/** Build a `user_id = ? AND tenant_id = ?` fragment + params for the data layer. */
export function scopeWhere(scope: UserScope): { sql: string; params: unknown[] } {
  return { sql: 'user_id = ? AND tenant_id = ?', params: [scope.userId, scope.tenantId] }
}

/** AND the not-soft-deleted predicate onto a where clause. */
export function notDeleted(where = ''): string {
  return where ? `(${where}) AND deleted_at IS NULL` : 'deleted_at IS NULL'
}

export function nowRFC3339(epochMs?: number): string {
  // GORM/SQLite stored datetimes as RFC3339-ish; keep it parseable both ways.
  return new Date(epochMs ?? Date.now()).toISOString()
}

export async function first<T = Row>(db: D1Database, sql: string, ...params: unknown[]): Promise<T | null> {
  return (await db.prepare(sql).bind(...params).first<T>()) ?? null
}

export async function all<T = Row>(db: D1Database, sql: string, ...params: unknown[]): Promise<T[]> {
  const res = await db.prepare(sql).bind(...params).all<T>()
  return res.results ?? []
}

export async function run(db: D1Database, sql: string, ...params: unknown[]): Promise<D1Result> {
  return db.prepare(sql).bind(...params).run()
}
