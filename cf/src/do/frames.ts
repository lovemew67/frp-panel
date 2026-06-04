/**
 * Control-stream frames. ONE logical message per WebSocket frame.
 *
 * Skeleton wire = JSON text (easy to build/debug in a DO without protoc). Production
 * should switch to binary `pb.ServerMessage`/`pb.ClientMessage` (reuse the existing
 * protos — `data` is opaque already-marshaled bytes); only these encode/decode
 * helpers + the agent transport file change. See docs/cf/02 §2.
 *
 * `data` carries base64 of the inner request/response proto bytes — exactly what the
 * Go ServerMessage.Data / ClientMessage.Data hold.
 */
import type { EventName } from '../events'

/** agent → DO (mirror of pb.ClientMessage) */
export interface AgentFrame {
  event: EventName | string
  clientId?: string
  sessionId?: string
  secret?: string
  data?: string // base64
}

/** DO → agent (mirror of pb.ServerMessage) */
export interface ServerFrame {
  event: EventName | string
  clientId?: string
  sessionId?: string
  data?: string // base64
}

export function encodeServerFrame(f: ServerFrame): string {
  return JSON.stringify(f)
}

export function decodeAgentFrame(raw: string | ArrayBuffer): AgentFrame {
  const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw)
  return JSON.parse(text) as AgentFrame
}

export function toB64(bytes: Uint8Array | null | undefined): string | undefined {
  if (!bytes || bytes.length === 0) return undefined
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

export function fromB64(b64: string | undefined): Uint8Array | null {
  if (!b64) return null
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
