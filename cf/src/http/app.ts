import { Hono } from 'hono'
import type { Context } from 'hono'
import type { Env } from '../env'
import type { Claims } from '../auth/jwt'
import type { UserRow } from '../db/users'
import type { UserScope } from '../db/client'

/** Hono context variables set by the auth middleware chain. */
export interface Vars {
  claims: Claims
  user: UserRow
  scope: UserScope
}

export type AppEnv = { Bindings: Env; Variables: Vars }

export function newRouter() {
  return new Hono<AppEnv>()
}

/** Parse a JSON request body, tolerating empty/invalid bodies (returns {}). */
export async function readBody<T>(c: Context<AppEnv>): Promise<Partial<T>> {
  try {
    return ((await c.req.json()) ?? {}) as Partial<T>
  } catch {
    return {}
  }
}
