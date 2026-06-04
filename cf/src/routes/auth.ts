import { deleteCookie } from 'hono/cookie'
import { newRouter, readBody } from '../http/app'
import { ok, err, RespCode, status } from '../http/envelope'
import { cookieConfig, registerEnabled } from '../env'
import { signToken, ALL_PERMISSIONS } from '../auth/jwt'
import { pushToken } from '../middleware/auth'
import { hashPassword, verifyPassword } from '../auth/password'
import {
  getUserByName,
  countUsers,
  createUser,
  nextUserId,
  setUserRole,
  UserRole,
  UserStatus,
} from '../db/users'

/**
 * Unauthenticated bootstrap routes (biz/master/auth/*):
 *   POST /api/v1/auth/login | /register | /cert ; GET /api/v1/auth/logout
 * The frps webhook POST /auth is mounted at root in src/index.ts.
 */
export const authRoutes = newRouter()

authRoutes.post('/login', async (c) => {
  const body = await readBody<{ username: string; password: string }>(c)
  const username = body.username ?? ''
  const user = await getUserByName(c.env.DB, username)
  if (!user || !(await verifyPassword(body.password ?? '', user.password ?? ''))) {
    return ok(c, { status: status(RespCode.INVALID, 'invalid username or password') })
  }
  // sole-user auto-promote to admin (biz/master/auth/login.go)
  if ((await countUsers(c.env.DB)) === 1 && user.role !== UserRole.Admin) {
    await setUserRole(c.env.DB, user.user_id, UserRole.Admin)
  }
  const ck = cookieConfig(c.env)
  const token = await signToken(c.env, user.user_id, ALL_PERMISSIONS, ck.age)
  // login UX depends on x-set-authorization being present (client stores the header).
  pushToken(c, token)
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), token })
})

authRoutes.post('/register', async (c) => {
  const body = await readBody<{ username: string; password: string; email: string }>(c)
  const total = await countUsers(c.env.DB)
  if (!registerEnabled(c.env) && total > 0) {
    return ok(c, { status: status(RespCode.INVALID, 'register is disabled') })
  }
  if (!body.username || !body.password) {
    return ok(c, { status: status(RespCode.INVALID, 'username and password are required') })
  }
  if (await getUserByName(c.env.DB, body.username)) {
    return ok(c, { status: status(RespCode.ALREADY_EXISTS, 'user already exists') })
  }
  const userId = await nextUserId(c.env.DB)
  await createUser(c.env.DB, {
    user_id: userId,
    user_name: body.username,
    password: await hashPassword(body.password),
    email: body.email ?? '',
    status: UserStatus.NORMAL,
    role: total === 0 ? UserRole.Admin : UserRole.Normal, // first user => admin
    tenant_id: 0,
    token: crypto.randomUUID(),
  })
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})

authRoutes.get('/logout', (c) => {
  deleteCookie(c, cookieConfig(c.env).name, { path: cookieConfig(c.env).path })
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})

/**
 * Agent cert bootstrap. With the DO transport, edge-TLS + the ConnectSecret replace
 * mTLS (docs/cf/01 §4). Returns an empty cert; if you keep mTLS, read the stored
 * `certs` row (name='default') and base64 it here.
 */
authRoutes.post('/cert', (c) => {
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), cert: '' })
})
