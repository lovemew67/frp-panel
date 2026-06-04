/**
 * Worker bindings + config. Mirrors the Master-relevant subset of the Go
 * `conf.Config` (conf/settings.go). Ports, DB DSN, frps, and all CLIENT_* /
 * workerd vars are intentionally absent — see docs/cf/01 §8.
 */
export interface Env {
  // bindings
  DB: D1Database
  ASSETS: Fetcher
  AGENT_HUB: DurableObjectNamespace

  // secrets (wrangler secret put)
  JWT_SECRET?: string // preferred: standalone HS256 key (clean cutover)
  APP_GLOBAL_SECRET?: string // fallback: derive key = hex(sha1(host:port:secret))

  // vars
  MASTER_API_HOST?: string // defaults to request host
  MASTER_API_PORT?: string // legacy; only used for derived-key compatibility
  MASTER_API_SCHEME?: string
  APP_COOKIE_NAME?: string
  APP_COOKIE_AGE?: string // seconds
  APP_COOKIE_PATH?: string
  APP_COOKIE_DOMAIN?: string
  APP_COOKIE_SECURE?: string
  APP_COOKIE_HTTP_ONLY?: string
  APP_ENABLE_REGISTER?: string
}

export interface CookieConfig {
  name: string
  age: number
  path: string
  domain: string
  secure: boolean
  httpOnly: boolean
}

export function cookieConfig(env: Env): CookieConfig {
  return {
    name: env.APP_COOKIE_NAME || 'frp-panel-cookie',
    age: int(env.APP_COOKIE_AGE, 86400),
    path: env.APP_COOKIE_PATH || '/',
    domain: env.APP_COOKIE_DOMAIN || '',
    secure: bool(env.APP_COOKIE_SECURE, true),
    httpOnly: bool(env.APP_COOKIE_HTTP_ONLY, true),
  }
}

export function registerEnabled(env: Env): boolean {
  return bool(env.APP_ENABLE_REGISTER, false)
}

function int(v: string | undefined, def: number): number {
  const n = v ? parseInt(v, 10) : NaN
  return Number.isFinite(n) ? n : def
}
function bool(v: string | undefined, def: boolean): boolean {
  if (v === undefined) return def
  return v === 'true' || v === '1'
}
