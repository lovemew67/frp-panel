import { DurableObject } from 'cloudflare:workers'
import type { Env } from '../env'
import { Event } from '../events'
import {
  decodeAgentFrame,
  encodeServerFrame,
  fromB64,
  toB64,
  type AgentFrame,
} from './frames'
import { timingSafeEqual } from '../auth/password'
import { encodeReq } from '../wire'

/**
 * One DO instance per agent (name = "client:<id>" or "server:<id>"). Holds the
 * single hibernatable control WebSocket and replaces the Go gRPC ServerSend stream
 * + ClientsManager + ClientRecvMap. See docs/cf/02.
 *
 * NOTE (skeleton): the pending-request map and log/pty routers live in instance
 * memory. They are rebuilt on wake; an awaited callAgent() keeps the DO pinned.
 * For production, do not hibernate during PTY/stream-log sessions and reject
 * orphaned pending requests on wake.
 */

interface Attachment {
  id: string
  type: 'client' | 'server'
  registered: boolean
  addr: string
}

interface Pending {
  resolve: (m: { event: string; data: Uint8Array | null }) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const CALL_TIMEOUT_MS = 30_000
const KEEPALIVE_MS = 45_000

export class AgentHub extends DurableObject<Env> {
  private pending = new Map<string, Pending>()
  /** logSessionId -> SSE stream controllers; ptySessionId -> browser ws. (skeleton hooks) */
  private logSubs = new Map<string, ReadableStreamDefaultController<Uint8Array>>()
  private ptySubs = new Map<string, WebSocket>()

  // ── DO entry: route agent-control / browser-log / browser-pty ─────────────
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname.endsWith('/log')) return this.handleLogSubscribe(request)
    if (url.pathname.includes('/pty')) return this.handlePtyConnect(request)
    return this.handleAgentConnect(request)
  }

  /** Agent control WebSocket upgrade (hibernatable). */
  private handleAgentConnect(request: Request): Response {
    const url = new URL(request.url)
    const id = url.searchParams.get('id') ?? ''
    const type = (url.searchParams.get('type') as 'client' | 'server') ?? 'client'
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected websocket', { status: 426 })
    }
    const pair = new WebSocketPair()
    const [client, server] = [pair[0], pair[1]]
    const addr = request.headers.get('cf-connecting-ip') ?? ''
    this.ctx.acceptWebSocket(server)
    server.serializeAttachment({ id, type, registered: false, addr } satisfies Attachment)
    return new Response(null, { status: 101, webSocket: client })
  }

  /**
   * Browser /log SSE subscription. The DO owns the stream and fans agent
   * EVENT_STREAM_LOG_DATA frames (tagged with logSessionId) into it. base64 lines
   * + \r\n, matching biz/master/streamlog/get_log.go.
   */
  private handleLogSubscribe(request: Request): Response {
    const url = new URL(request.url)
    const pkgs = (url.searchParams.get('pkgs') ?? '').split(',').filter(Boolean)
    const logSessionId = crypto.randomUUID()
    const self = this
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        self.logSubs.set(logSessionId, controller)
        self.sendAgentSession(Event.START_STREAM_LOG, logSessionId, encodeReq(Event.START_STREAM_LOG, { pkgs }))
      },
      cancel() {
        self.logSubs.delete(logSessionId)
        self.sendAgentSession(Event.STOP_STREAM_LOG, logSessionId, null)
      },
    })
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
        'Content-Encoding': 'none',
      },
    })
  }

  /**
   * Browser /pty WebSocket bridge. Browser → agent: JSON {data} / {height,width}
   * become EVENT_PTY_DATA / EVENT_PTY_RESIZE. Agent → browser: EVENT_PTY_DATA frames
   * become binary; EVENT_PTY_DONE closes. The pty socket is a standard (non-hibernatable)
   * accept since the session is short-lived/active.
   */
  private handlePtyConnect(request: Request): Response {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected websocket', { status: 426 })
    }
    const url = new URL(request.url)
    const height = Number(url.searchParams.get('height') ?? 0)
    const width = Number(url.searchParams.get('width') ?? 0)
    const ptySessionId = crypto.randomUUID()
    const pair = new WebSocketPair()
    const [client, server] = [pair[0], pair[1]]
    server.accept()
    this.ptySubs.set(ptySessionId, server)
    server.addEventListener('message', (ev: MessageEvent) => {
      if (typeof ev.data !== 'string') return
      let msg: { data?: string; height?: number; width?: number }
      try {
        msg = JSON.parse(ev.data)
      } catch {
        return
      }
      if (typeof msg.data === 'string') {
        this.sendAgentSession(Event.PTY_DATA, ptySessionId, new TextEncoder().encode(msg.data))
      } else if (msg.height !== undefined || msg.width !== undefined) {
        this.sendAgentSession(Event.PTY_RESIZE, ptySessionId, new TextEncoder().encode(JSON.stringify({ height: msg.height, width: msg.width })))
      }
    })
    server.addEventListener('close', () => {
      this.ptySubs.delete(ptySessionId)
      this.sendAgentSession(Event.PTY_DONE, ptySessionId, null)
    })
    this.sendAgentSession(Event.START_PTY_CONNECT, ptySessionId, new TextEncoder().encode(JSON.stringify({ height, width })))
    const headers = new Headers()
    const proto = request.headers.get('Sec-WebSocket-Protocol')
    if (proto) headers.set('Sec-WebSocket-Protocol', proto.split(',')[0].trim())
    return new Response(null, { status: 101, webSocket: client, headers })
  }

  // ── inbound frames ───────────────────────────────────────────────────────
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    let frame: AgentFrame
    try {
      frame = decodeAgentFrame(message)
    } catch {
      return
    }
    const att = ws.deserializeAttachment() as Attachment | null
    if (!att) return

    if (!att.registered) {
      await this.handleRegister(ws, att, frame)
      return
    }

    // correlated response?
    if (frame.sessionId && this.pending.has(frame.sessionId)) {
      const waiter = this.pending.get(frame.sessionId)!
      this.pending.delete(frame.sessionId)
      clearTimeout(waiter.timer)
      if (frame.event === Event.ERROR) {
        const text = frame.data ? new TextDecoder().decode(fromB64(frame.data)!) : 'agent error'
        waiter.reject(new Error(text))
      } else {
        waiter.resolve({ event: frame.event, data: fromB64(frame.data) })
      }
      return
    }

    // unsolicited
    this.routeUnsolicited(frame)
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.failAllPending('agent disconnected')
    await this.markLastSeen(ws)
  }
  async webSocketError(ws: WebSocket): Promise<void> {
    this.failAllPending('agent socket error')
    await this.markLastSeen(ws)
  }

  // ── DO RPC methods (called from Hono handlers via the stub) ───────────────

  /** Push an event to the agent and await its correlated reply (with timeout). */
  async callAgent(
    event: string,
    data: Uint8Array | null,
    timeoutMs = CALL_TIMEOUT_MS,
  ): Promise<{ event: string; data: Uint8Array | null }> {
    const ws = this.liveSocket()
    if (!ws) throw new Error('agent offline')
    const sessionId = crypto.randomUUID()
    const att = ws.deserializeAttachment() as Attachment
    const p = new Promise<{ event: string; data: Uint8Array | null }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(sessionId)
        reject(new Error('agent call timeout'))
      }, timeoutMs)
      this.pending.set(sessionId, { resolve, reject, timer })
    })
    ws.send(encodeServerFrame({ event, clientId: att.id, sessionId, data: toB64(data ?? undefined) }))
    return p
  }

  /** Fire-and-forget (matches Go's goroutine START/STOP that doesn't await). */
  async sendAgent(event: string, data: Uint8Array | null): Promise<boolean> {
    const ws = this.liveSocket()
    if (!ws) return false
    const att = ws.deserializeAttachment() as Attachment
    ws.send(encodeServerFrame({ event, clientId: att.id, data: toB64(data ?? undefined) }))
    return true
  }

  /** Fire-and-forget with an explicit sessionId (stream-log / pty multiplexing). */
  private sendAgentSession(event: string, sessionId: string, data: Uint8Array | null): boolean {
    const ws = this.liveSocket()
    if (!ws) return false
    const att = ws.deserializeAttachment() as Attachment
    ws.send(encodeServerFrame({ event, clientId: att.id, sessionId, data: toB64(data ?? undefined) }))
    return true
  }

  /** Liveness — does this DO currently hold a registered socket? */
  async online(): Promise<boolean> {
    return this.liveSocket() !== null
  }

  /** Ping/RTT + version probe. Returns RTT ms + the raw PONG payload (ClientVersion bytes). */
  async ping(timeoutMs = 5_000): Promise<{ online: boolean; rttMs: number; version: Uint8Array | null }> {
    if (!this.liveSocket()) return { online: false, rttMs: -1, version: null }
    const start = Date.now()
    try {
      const pong = await this.callAgent(Event.PING, null, timeoutMs)
      return { online: true, rttMs: Date.now() - start, version: pong.data }
    } catch {
      return { online: true, rttMs: -1, version: null }
    }
  }

  // ── alarm: keepalive + last_seen refresh ──────────────────────────────────
  async alarm(): Promise<void> {
    const ws = this.liveSocket()
    if (ws) {
      try {
        await this.ping(5_000)
      } catch {
        /* ignore */
      }
      await this.markLastSeen(ws)
      await this.ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS)
    }
  }

  // ── internals ──────────────────────────────────────────────────────────
  private async handleRegister(ws: WebSocket, att: Attachment, frame: AgentFrame): Promise<void> {
    const wantClient = frame.event === Event.REGISTER_CLIENT
    const wantServer = frame.event === Event.REGISTER_SERVER
    if (!wantClient && !wantServer) {
      ws.close(4400, 'expected register frame')
      return
    }
    const id = frame.clientId ?? att.id
    const secret = frame.secret ?? ''
    const ok = await this.validateSecret(wantServer ? 'server' : 'client', id, secret)
    if (!ok) {
      ws.close(4401, 'invalid secret')
      return
    }
    // Idempotent re-register: drop any prior socket for this agent so liveSocket()
    // never targets a stale connection after a reconnect into the same DO instance.
    for (const other of this.ctx.getWebSockets()) {
      if (other === ws) continue
      try {
        other.close(4000, 'replaced by new connection')
      } catch {
        /* already closing */
      }
    }
    att.registered = true
    att.id = id
    att.type = wantServer ? 'server' : 'client'
    ws.serializeAttachment(att)
    await this.markLastSeen(ws)
    // echo register ack (Go reuses session_id = client_id for the ack)
    ws.send(encodeServerFrame({ event: frame.event, clientId: id, sessionId: id }))
    await this.ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS)
  }

  private async validateSecret(kind: 'client' | 'server', id: string, secret: string): Promise<boolean> {
    if (!id || !secret) return false
    const table = kind === 'server' ? 'servers' : 'clients'
    const idCol = kind === 'server' ? 'server_id' : 'client_id'
    const row = await this.env.DB.prepare(
      `SELECT connect_secret FROM ${table} WHERE ${idCol} = ? AND deleted_at IS NULL`,
    )
      .bind(id)
      .first<{ connect_secret: string }>()
    if (!row) return false
    return timingSafeEqual(secret, row.connect_secret)
  }

  private liveSocket(): WebSocket | null {
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null
      if (att?.registered) return ws
    }
    return null
  }

  private failAllPending(reason: string): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(new Error(reason))
    }
    this.pending.clear()
  }

  private async markLastSeen(ws: WebSocket): Promise<void> {
    const att = ws.deserializeAttachment() as Attachment | null
    if (!att?.registered || att.type !== 'client') return
    try {
      await this.env.DB.prepare('UPDATE clients SET last_seen_at = ? WHERE client_id = ?')
        .bind(new Date().toISOString(), att.id)
        .run()
    } catch {
      /* best-effort */
    }
  }

  /** Unsolicited agent frames: stream-log lines and PTY output (sessionId = log/pty id). */
  private routeUnsolicited(frame: AgentFrame): void {
    switch (frame.event) {
      case Event.STREAM_LOG_DATA: {
        // The agent has a single log hook (not per-subscriber), so broadcast each line
        // to every SSE subscriber of this agent. The inner data is the agent's already-
        // base64'd line (PushClientStreamLogReq.Log); the SSE wants that string + \r\n.
        const inner = fromB64(frame.data)
        if (inner && this.logSubs.size > 0) {
          const line = new Uint8Array(inner.length + 2)
          line.set(inner)
          line[inner.length] = 0x0d // \r
          line[inner.length + 1] = 0x0a // \n
          for (const ctrl of this.logSubs.values()) {
            try {
              ctrl.enqueue(line)
            } catch {
              /* stream closed */
            }
          }
        }
        break
      }
      case Event.PTY_DATA: {
        const sock = frame.sessionId ? this.ptySubs.get(frame.sessionId) : undefined
        const bytes = fromB64(frame.data)
        if (sock && bytes) {
          try {
            sock.send(bytes)
          } catch {
            /* socket closed */
          }
        }
        break
      }
      case Event.PTY_DONE: {
        if (frame.sessionId) {
          const sock = this.ptySubs.get(frame.sessionId)
          if (sock) {
            try {
              sock.close(1000, 'pty done')
            } catch {
              /* already closed */
            }
          }
          this.ptySubs.delete(frame.sessionId)
        }
        break
      }
      default:
        // PONG with no matching pending (e.g. after timeout) — ignore.
        break
    }
  }
}
