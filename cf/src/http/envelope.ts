import type { Context } from 'hono'

/**
 * The load-bearing response envelope. The www/ SPA's axios interceptor throws
 * `res.data.msg` when `res.data.code != 200`, then decodes `Resp.fromJson(res.data.body)`.
 * HTTP status is ALWAYS 200 for JSON API responses (success AND error).
 * See common/result.go + common/response.go, docs/cf/01 §2.2.
 */

/** common.RespCode enum, emitted by protobuf-ts as string names (body.status.code). */
export const RespCode = {
  UNSPECIFIED: 'RESP_CODE_UNSPECIFIED',
  SUCCESS: 'RESP_CODE_SUCCESS',
  NOT_FOUND: 'RESP_CODE_NOT_FOUND',
  ALREADY_EXISTS: 'RESP_CODE_ALREADY_EXISTS',
  INVALID: 'RESP_CODE_INVALID',
  FINISH: 'RESP_CODE_FINISH',
  UNAUTHORIZED: 'RESP_CODE_UNAUTHORIZED',
} as const
export type RespCodeName = (typeof RespCode)[keyof typeof RespCode]

/** common.Status — the in-body domain status. */
export function status(code: RespCodeName, message = ''): { code: RespCodeName; message: string } {
  return { code, message }
}

/** Success: {code:200, msg:"success", body:<proto-json>} */
export function ok(c: Context, body: unknown) {
  return c.json({ code: 200, msg: 'success', body })
}

/**
 * Handler/validation error: {code:500, msg, body?}. HTTP 200 (the interceptor
 * keys off the JSON code, not the HTTP status). `body` is optional — when given
 * it usually carries a partial proto with status.code = RESP_CODE_INVALID.
 */
export function err(c: Context, msg: string, body?: unknown) {
  return c.json(body === undefined ? { code: 500, msg } : { code: 500, msg, body })
}

/** Unauthorized: {code:401, msg} (no body). HTTP 200, matching ErrUnAuthorized JSON path. */
export function unauth(c: Context, msg: string) {
  return c.json({ code: 401, msg })
}

/** Not-yet-ported handler — keeps routing + auth correct while returning a clean error. */
export function notImplemented(c: Context, what: string) {
  return err(c, `not implemented on cloudflare master yet: ${what}`, {
    status: status(RespCode.INVALID, 'not implemented'),
  })
}
