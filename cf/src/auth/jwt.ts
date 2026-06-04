import { SignJWT, jwtVerify, type JWTPayload } from 'jose'
import type { Env } from '../env'

/**
 * JWT compatibility with the Go Master (middleware/jwt.go, utils/jwt.go,
 * conf/helper.go:27). HS256, claims: x-vaala-userid (int), permissions
 * ([{method,path}]), iat, exp. The alg is PINNED to HS256 (the Go ParseToken
 * does not pin it — we close that gap). See docs/cf/01 §4.
 */

export const USERID_CLAIM = 'x-vaala-userid'
export const PERMISSIONS_CLAIM = 'permissions'

export interface ApiPermission {
  method: string
  path: string
}

export interface Claims extends JWTPayload {
  [USERID_CLAIM]: number
  [PERMISSIONS_CLAIM]: ApiPermission[]
}

export const ALL_PERMISSIONS: ApiPermission[] = [{ method: '*', path: '*' }]

/**
 * Resolve the HMAC key. CHOSEN STRATEGY (decision 1): DERIVE
 * key = hex(sha1("MASTER_API_HOST:MASTER_API_PORT:APP_GLOBAL_SECRET")) and use the
 * 40-char lowercase-hex string's UTF-8 bytes as the key (do NOT re-hash) — matches
 * Go utils.SHA1 / conf.JWTSecret, so existing Go-issued tokens stay valid.
 *
 * IMPORTANT: these three values MUST equal the prior Go master's config. They come
 * from configured env (NOT the request host) — otherwise the derived key drifts and
 * tokens break. A standalone JWT_SECRET is still honored as an override if set.
 */
let cachedKey: Uint8Array | undefined
export async function jwtKey(env: Env): Promise<Uint8Array> {
  if (cachedKey) return cachedKey
  if (env.JWT_SECRET) {
    cachedKey = new TextEncoder().encode(env.JWT_SECRET)
    return cachedKey
  }
  const host = env.MASTER_API_HOST ?? ''
  const port = env.MASTER_API_PORT ?? ''
  const secret = env.APP_GLOBAL_SECRET ?? 'frp-panel'
  const hex = await sha1Hex(`${host}:${port}:${secret}`)
  cachedKey = new TextEncoder().encode(hex)
  return cachedKey
}

async function sha1Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(input))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export async function signToken(
  env: Env,
  userId: number,
  permissions: ApiPermission[],
  ttlSeconds: number,
): Promise<string> {
  const key = await jwtKey(env)
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({ [USERID_CLAIM]: userId, [PERMISSIONS_CLAIM]: permissions })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt(now)
    .setExpirationTime(now + ttlSeconds)
    .sign(key)
}

export async function verifyToken(env: Env, token: string): Promise<Claims> {
  const key = await jwtKey(env)
  const { payload } = await jwtVerify(token, key, { algorithms: ['HS256'] })
  return payload as Claims
}
