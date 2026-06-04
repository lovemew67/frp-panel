import { first, all, run, nowRFC3339 } from './client'

/** Mirrors the `users` table (models/user.go). status: 0=UNKNOWN 1=NORMAL 2=BANED. */
export interface UserRow {
  user_id: number
  user_name: string
  password: string | null
  email: string | null
  status: number | null
  role: string | null
  tenant_id: number | null
  token: string | null
  created_at: string | null
  updated_at: string | null
}

export const UserStatus = { UNKNOWN: 0, NORMAL: 1, BANED: 2 } as const
export const UserRole = { Admin: 'admin', Normal: 'normal' } as const

export function getUserById(db: D1Database, userId: number) {
  return first<UserRow>(db, 'SELECT * FROM users WHERE user_id = ? AND deleted_at IS NULL', userId)
}

export function getUserByName(db: D1Database, name: string) {
  return first<UserRow>(db, 'SELECT * FROM users WHERE user_name = ? AND deleted_at IS NULL', name)
}

export async function countUsers(db: D1Database): Promise<number> {
  const r = await first<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM users WHERE deleted_at IS NULL')
  return r?.n ?? 0
}

/** Next user_id (app-assigned PK; user 1 = admin). */
export async function nextUserId(db: D1Database): Promise<number> {
  const r = await first<{ m: number | null }>(db, 'SELECT MAX(user_id) AS m FROM users')
  return (r?.m ?? 0) + 1
}

export async function createUser(db: D1Database, u: Partial<UserRow> & { user_id: number; user_name: string }): Promise<void> {
  const ts = nowRFC3339()
  await run(
    db,
    `INSERT INTO users (user_id, user_name, password, email, status, role, tenant_id, token, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    u.user_id,
    u.user_name,
    u.password ?? null,
    u.email ?? null,
    u.status ?? UserStatus.NORMAL,
    u.role ?? UserRole.Normal,
    u.tenant_id ?? 0,
    u.token ?? null,
    ts,
    ts,
  )
}

export async function setUserRole(db: D1Database, userId: number, role: string): Promise<void> {
  await run(db, 'UPDATE users SET role = ?, updated_at = ? WHERE user_id = ?', role, nowRFC3339(), userId)
}

export function listUsers(db: D1Database) {
  return all<UserRow>(db, 'SELECT * FROM users WHERE deleted_at IS NULL')
}

/** Update the current user's profile fields (only the provided ones). */
export async function updateUserProfile(
  db: D1Database,
  userId: number,
  f: { email?: string; password?: string; userName?: string; token?: string },
): Promise<void> {
  await run(
    db,
    `UPDATE users SET
        email = COALESCE(?, email), password = COALESCE(?, password),
        user_name = COALESCE(?, user_name), token = COALESCE(?, token), updated_at = ?
      WHERE user_id = ?`,
    f.email || null,
    f.password || null,
    f.userName || null,
    f.token || null,
    nowRFC3339(),
    userId,
  )
}
