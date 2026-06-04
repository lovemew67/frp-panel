import { getCookie, setCookie } from 'hono/cookie'
import type { Context, MiddlewareHandler } from 'hono'
import type { AppEnv } from '../http/app'
import { cookieConfig } from '../env'
import { unauth, err, RespCode, status } from '../http/envelope'
import {
  verifyToken,
  signToken,
  USERID_CLAIM,
  PERMISSIONS_CLAIM,
  type ApiPermission,
} from '../auth/jwt'
import { getUserById, UserStatus } from '../db/users'

const SET_TOKEN_HEADER = 'x-set-authorization' // defs.SetAuthorizationKey
const TRACE_ID_HEADER = 'TraceID'

/** Extract the token: ?token= query → cookie → Authorization: Bearer. (middleware/jwt.go) */
function extractToken(c: Context<AppEnv>, cookieName: string): string | null {
  const q = c.req.query('token')
  if (q) return q
  const ck = getCookie(c, cookieName)
  if (ck) return ck
  const auth = c.req.header('authorization') || c.req.header('Authorization')
  if (auth && auth.startsWith('Bearer ')) return auth.slice('Bearer '.length)
  return null
}

/**
 * Stage 1 — JWT: parse + verify (HS256 pinned), copy claims to context, and do the
 * sliding refresh: if more than half of CookieAge has elapsed, re-sign and push the
 * new token via Set-Cookie + x-set-authorization (frontend stores the header value).
 */
export const jwtAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.header(TRACE_ID_HEADER, crypto.randomUUID())
  const ck = cookieConfig(c.env)
  const token = extractToken(c, ck.name)
  if (!token) return unauth(c, 'token not found')

  let claims
  try {
    claims = await verifyToken(c.env, token)
  } catch {
    return unauth(c, 'token invalid')
  }
  c.set('claims', claims)

  // sliding refresh
  const now = Math.floor(Date.now() / 1000)
  const exp = (claims.exp as number) ?? 0
  if (exp && now + ck.age / 2 >= exp) {
    const fresh = await signToken(
      c.env,
      claims[USERID_CLAIM],
      (claims[PERMISSIONS_CLAIM] as ApiPermission[]) ?? [],
      ck.age,
    )
    c.header(SET_TOKEN_HEADER, fresh)
    setCookie(c, ck.name, fresh, {
      path: ck.path,
      domain: ck.domain || undefined,
      secure: ck.secure,
      httpOnly: ck.httpOnly,
      maxAge: ck.age,
    })
  }
  await next()
}

/** Stage 2 — AuthCtx: load the user row, reject if missing/banned, set scope. */
export const authCtx: MiddlewareHandler<AppEnv> = async (c, next) => {
  const uid = c.get('claims')?.[USERID_CLAIM]
  if (!uid) return unauth(c, 'token invalid')
  const user = await getUserById(c.env.DB, uid)
  if (!user) return unauth(c, 'token invalid')
  if (user.status === UserStatus.BANED) return unauth(c, 'user banned')
  c.set('user', user)
  c.set('scope', { userId: user.user_id, tenantId: user.tenant_id ?? 0 })
  await next()
}

/**
 * Stage 3 — RBAC: allow if any permission matches. method == '*' || == reqMethod,
 * AND path == '*' || unanchored RegExp(path).test(reqPath). Empty perms → deny.
 * Mirrors middleware/rbac.go (casbin is NOT used). See docs/cf/01 §4.
 */
export const rbac: MiddlewareHandler<AppEnv> = async (c, next) => {
  const perms = (c.get('claims')?.[PERMISSIONS_CLAIM] as ApiPermission[]) ?? []
  const method = c.req.method
  const path = new URL(c.req.url).pathname
  const allowed = perms.some((p) => {
    if (p.method !== '*' && p.method !== method) return false
    if (p.path === '*') return true
    try {
      return new RegExp(p.path).test(path) // unanchored, like Go regexp.MatchString
    } catch {
      return false
    }
  })
  if (!allowed) {
    return err(c, 'user has no permission', { status: status(RespCode.INVALID, 'user has no permission') })
  }
  await next()
}

/** The full authenticated chain for the /api/v1 group (minus /auth/*). */
export const authenticated: MiddlewareHandler<AppEnv>[] = [jwtAuth, authCtx, rbac]

/** Push a freshly-minted token on the login/refresh responses (Set-Cookie + header). */
export function pushToken(c: Context<AppEnv>, token: string) {
  const ck = cookieConfig(c.env)
  c.header(SET_TOKEN_HEADER, token)
  setCookie(c, ck.name, token, {
    path: ck.path,
    domain: ck.domain || undefined,
    secure: ck.secure,
    httpOnly: ck.httpOnly,
    maxAge: ck.age,
  })
}
