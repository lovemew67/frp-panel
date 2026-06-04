import { newRouter, readBody } from '../http/app'
import { ok, err, RespCode, status } from '../http/envelope'
import { signToken, PERMISSIONS_CLAIM, type ApiPermission } from '../auth/jwt'
import { hashPassword } from '../auth/password'
import { updateUserProfile, type UserRow } from '../db/users'
import { syncTunnel } from '../services/sync-tunnel'

export const userRoutes = newRouter()

/** common.User uses PascalCase proto field names — protobuf-ts keeps them verbatim. */
function toPbUser(u: UserRow) {
  return {
    UserID: u.user_id,
    TenantID: u.tenant_id ?? 0,
    UserName: u.user_name,
    Email: u.email ?? '',
    Status: u.status ?? 0,
    Role: u.role ?? '',
    Token: u.token ?? '',
  }
}

userRoutes.post('/get', (c) => {
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), userInfo: toPbUser(c.get('user')) })
})

/** Update the current user (common.User uses PascalCase field names). */
userRoutes.post('/update', async (c) => {
  const b = await readBody<{ userInfo: { Email?: string; RawPassword?: string; UserName?: string; Token?: string } }>(c)
  const ui = b.userInfo ?? {}
  const user = c.get('user')
  const password = ui.RawPassword ? await hashPassword(ui.RawPassword) : undefined
  await updateUserProfile(c.env.DB, user.user_id, { email: ui.Email, password, userName: ui.UserName, token: ui.Token })
  // Propagate the (possibly new) username + auth token into every client's frpc config.
  await syncTunnel(c.env, c.get('scope'), ui.UserName || user.user_name, ui.Token || user.token || '')
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})

/**
 * Mint a scoped token for the current user (biz/master/user/sign_token.go), enforcing
 * that the requested permissions are a SUBSET of the caller's own — closing the Go
 * privilege-escalation gap (a scoped-token holder could otherwise mint a broader token).
 * The wildcard login token `[{*,*}]` dominates everything, so normal users sign any scope.
 */
userRoutes.post('/sign-token', async (c) => {
  const body = await readBody<{ expiresIn: string | number; permissions: ApiPermission[] }>(c)
  const ttl = Number(body.expiresIn ?? 0) || 86400
  const requested = body.permissions ?? []
  const caller = (c.get('claims')[PERMISSIONS_CLAIM] as ApiPermission[]) ?? []

  // A requested {method,path} is allowed only if some caller permission dominates it:
  // method '*' or exact, AND path '*' or the exact same pattern (conservative — never
  // grants a pattern the caller doesn't already hold).
  const dominated = (r: ApiPermission): boolean =>
    caller.some((cp) => (cp.method === '*' || cp.method === r.method) && (cp.path === '*' || cp.path === r.path))
  if (!requested.every(dominated)) {
    return err(c, 'requested permissions exceed your own', { status: status(RespCode.INVALID, 'permission denied') })
  }

  const token = await signToken(c.env, c.get('user').user_id, requested, ttl)
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), token })
})
