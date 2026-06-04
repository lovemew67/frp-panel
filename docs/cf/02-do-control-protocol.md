# `AgentHub` Durable Object — Long-Connection Control Protocol

This specifies the Durable Object that replaces the Go Master's gRPC
`Master.ServerSend` bidirectional stream and the auxiliary `PTYConnect` /
`PushStreamLog` streams.

Authoritative Go references:
`idl/rpc_master.proto`, `services/master/grpc_server.go:145`,
`services/rpc/client.go:31` (CallClient + `ClientRecvMap`),
`services/rpc/client_manager.go` (`ClientsManager`),
`biz/{client,server}/rpc_handler.go` (event→handler tables),
`services/app/helper.go:42` (`WrapperServerMsg`),
`biz/master/streamlog/*`, `biz/master/shell/*`, `biz/common/pty.go`.

---

## 1. Instance model

- **One DO instance per agent.** Name = `"client:" + clientId` or
  `"server:" + serverId`. The Go `ClientsManager` keys client and server streams in
  the **same** namespace by `client_id`; namespacing the DO name removes any
  collision risk and lets any Worker route with
  `env.AGENT_HUB.get(env.AGENT_HUB.idFromName(name))`.
- Each instance holds **at most one** live control WebSocket to that agent (a
  reconnect replaces the old socket, matching the Go `ClientController.Add` which
  stops the previous handler).
- A small **directory** is kept in D1 (`clients.last_seen_at`, a derived online
  view) so `platform/clientsstatus` can answer for many agents without waking each DO.

## 2. Transport & framing

- WebSocket, accepted with the **Hibernation API**: `state.acceptWebSocket(server)`.
  Identity survives hibernation via
  `server.serializeAttachment({ id, type, addr })`.
- **One logical message per WS frame.**
- **Frame wire format** — two options, same semantics:
  - **Production (recommended):** binary frame = marshaled `pb.ServerMessage`
    (DO→agent) / `pb.ClientMessage` (agent→DO). `Data` stays opaque bytes (already a
    marshaled inner proto). No re-encoding.
  - **Skeleton default (this PR):** JSON text frame — easy to build & debug in a DO
    without protoc:
    ```jsonc
    // agent → DO  (mirror of pb.ClientMessage)
    { "event": "EVENT_REGISTER_CLIENT", "clientId": "c1", "sessionId": "uuid",
      "secret": "…", "data": "<base64>" }
    // DO → agent  (mirror of pb.ServerMessage)
    { "event": "EVENT_START_FRPC", "clientId": "c1", "sessionId": "uuid",
      "data": "<base64>" }
    ```
    `data` is base64 of the inner request/response proto bytes (exactly what the Go
    `ServerMessage.Data` / `ClientMessage.Data` carry).

> **CORRECTION (post-verification):** the OUTER frame is JSON, but the INNER `data`
> MUST be **binary protobuf**, not JSON — the Go agent does `proto.Unmarshal` on
> `ServerMessage.Data` (services/app/helper.go) and `proto.Marshal` on replies
> (common/response.go). The Worker therefore encodes/decodes `data` with the generated
> protobuf-ts classes in [`cf/src/wire.ts`](../../cf/src/wire.ts) (`encodeReq(event,…)` /
> `decodeResp(event,…)`), keyed by event. The original skeleton put JSON in `data`
> (`codec.ts` `jsonBytes`), which an adversarial verify pass found breaks every
> payload-carrying control event (agent can't decode → no reply → DO `callAgent`
> timeout). `codec.ts` now survives only behind the Phase-3 `stream.ts` placeholder.

`Event` enum values port 1:1 from `idl/rpc_master.proto` (plus a few **new**
multiplexing events listed in §6/§7).

## 3. Connection lifecycle

```
agent ──ws──▶ Worker GET /agent/connect?id=<id>&type=client|server
                       │  (Worker authenticates the upgrade OR defers to in-band register)
                       ▼
              env.AGENT_HUB.idFromName("client:"+id) → stub.fetch(upgrade)
                       ▼
                 AgentHub.fetch(): new WebSocketPair; state.acceptWebSocket(server)
                       │
   1st frame must be ◀─┘  EVENT_REGISTER_CLIENT/SERVER { clientId, secret }
                       ▼
        validate secret vs D1 (clients/servers.connect_secret, timing-safe)
          ok → serializeAttachment({id,type}); echo register ServerMessage; mark live
          bad → close(4401)
```
Reconnect: the agent's existing fixed-3s reconnect loop maps directly to WS reconnect.
Register must be **idempotent** (a new socket supersedes the old; clear stale pending
requests).

Auth choice: prefer authenticating at the HTTP upgrade (check id+secret against D1 in
the Worker, pass `id` into the DO) so routing to `idFromName(id)` happens before the
socket is accepted; the in-band register handshake is still validated as defense in
depth and to mirror the Go flow.

## 4. Request/response correlation (`callAgent`)

Mirrors `services/rpc/client.go` `CallClient` + `ClientRecvMap`, with a timeout the
Go code lacks.

DO state (in-memory; rebuilt on wake): `pending: Map<sessionId, {resolve, reject, timer}>`.

```ts
// DO RPC method invoked by a Hono handler via the stub
async callAgent(event: string, data: Uint8Array, timeoutMs = 30_000): Promise<ClientMessage> {
  const ws = this.liveSocket();                      // state.getWebSockets()[0]
  if (!ws) throw new AgentOffline();
  const sessionId = crypto.randomUUID();
  const p = new Promise<ClientMessage>((resolve, reject) => {
    const timer = setTimeout(() => { this.pending.delete(sessionId); reject(new Timeout()); }, timeoutMs);
    this.pending.set(sessionId, { resolve, reject, timer });
  });
  ws.send(encodeServerMessage({ event, clientId: this.id, sessionId, data }));
  return p;
}

webSocketMessage(ws, raw) {
  const msg = decodeClientMessage(raw);              // ClientMessage
  const waiter = this.pending.get(msg.sessionId);
  if (waiter) {
    this.pending.delete(msg.sessionId);
    clearTimeout(waiter.timer);
    if (msg.event === 'EVENT_ERROR') waiter.reject(new AgentError(text(msg.data)));
    else waiter.resolve(msg);
    return;
  }
  // unsolicited frames: PONG, STREAM_LOG_DATA, PTY_DATA/RESIZE/DONE → §6/§7
  this.routeUnsolicited(msg);
}
```

REST → DO → reply (e.g. `POST /api/v1/frpc/start`):
```ts
// handler (src/routes/frpc.ts) — after the D1 write
const stub = c.env.AGENT_HUB.get(c.env.AGENT_HUB.idFromName('client:' + clientId));
try {
  const reply = await stub.callAgent('EVENT_START_FRPC', encodeStartFRPCRequest(req));
  return ok(c, decodeStartFRPCResponse(reply.data));
} catch (e) {
  // Go fires START/STOP in a goroutine and returns SUCCESS without awaiting.
  // On CF, awaiting (with timeout) is cheap and gives better UX; on AgentOffline
  // you may still return success + a "queued/offline" status to match Go behavior.
}
```
The Go behavior fires START/STOP **async** and returns SUCCESS immediately. The DO
makes awaiting cheap; choose per-endpoint whether to await the reply (better UX) or
fire-and-forget (faithful). Either way, enforce a timeout.

`EVENT_ERROR` from the agent ⇒ reject the waiter with the carried message
(`WrapperServerMsg` returns `{Event: EVENT_ERROR, Data: errString}`).

## 5. Liveness / online status / ping

Replaces `biz/master/platform/get_clients_status.go` (which sends a live
`EVENT_PING` per request and measures RTT).

- **Online** = the DO currently holds an accepted socket
  (`state.getWebSockets().length > 0`).
- **Ping/RTT + version:** a `ping()` DO method sends `EVENT_PING` (CommonRequest) and
  awaits `EVENT_PONG` (carrying `ClientVersion` in `data`) via the same correlation
  map; the RTT is the round trip. Used by `platform/clientsstatus`.
- **Disconnect:** `webSocketClose` / `webSocketError` → mark offline, reject all
  pending, update D1 `last_seen_at`. (Go equivalent: `rpc.Recv` detecting EOF.)
- **Keepalive:** a DO **alarm** (e.g. every 30–60s) sends a ping and refreshes
  `last_seen_at` in D1, so the read path can report status without waking each agent.
  Also covers the Go behavior of bumping `last_seen` on the 30s `PullClientConfig`
  poll (now an HTTP `/agent/pull_*` endpoint).
- **Hibernation caveat:** do **not** hibernate mid-PTY/mid-stream-log; for plain
  control, hibernation is fine because fire-and-forget events don't need in-memory
  state and awaited calls keep the DO pinned. Reject orphaned `pending` entries on
  wake.

## 6. Stream-log (SSE) multiplexed over the agent WS

Go uses two channels: a control `EVENT_START_STREAM_LOG` over `ServerSend` **plus** a
separate `PushClientStreamLog` client-streaming RPC the agent opens to push lines
(`biz/master/streamlog/{get_log,collect_log}.go`). On CF we **collapse both into the
single agent WS**:

```
browser  GET /api/v1/log?id=<clientId>&pkgs=<csv>   (auth via cookie/?token=)
   │  Worker opens a streaming Response (ReadableStream, text/event-stream)
   │  and registers the writer in the AgentHub under a logSessionId
   ▼
AgentHub.callAgent('EVENT_START_STREAM_LOG', {pkgs, logSessionId})  (fire, keep DO awake)
   ▲   agent pushes  EVENT_STREAM_LOG_DATA { logSessionId, line(base64) }  (unsolicited)
   │   DO fans each line to the subscribed SSE writer(s) → "<base64>\r\n"
   ▼
browser closes → EVENT_STOP_STREAM_LOG → DO unregisters writer
```
Preserve the `/log` response headers exactly (`text/event-stream`, `Cache-Control:
no-cache`, `Connection: keep-alive`, `Access-Control-Allow-Origin: *`,
`Content-Encoding: none`) and the per-line `base64 + \r\n` framing
(`biz/master/streamlog/get_log.go:62`). Multiple browsers may subscribe to one
agent's log → fan-out set keyed by `logSessionId`.

New events: `EVENT_STREAM_LOG_DATA` (agent→DO, unsolicited). `START/STOP_STREAM_LOG`
already exist.

## 7. PTY multiplexed over the agent WS

Hardest piece. Go opens a **separate** `PTYConnect` bidi stream that the agent dials
back, correlated to the browser by a pty `session_id` returned through `ServerSend`
(`biz/master/shell/{handler,recv_mgr,mgr}.go`, `biz/common/pty.go`). On CF the agent
cannot open arbitrary new outbound streams to a DO, so we **multiplex PTY over the
single agent WS**:

```
browser  WS /api/v1/pty/:clientID?height=<r>&width=<c>   (auth via cookie/?token=)
   │  Worker creates a WebSocketPair, hands the server end to AgentHub with a ptySessionId
   ▼
AgentHub.callAgent('EVENT_START_PTY_CONNECT', { ptySessionId, height, width })
   browser → DO : JSON {data} (keystrokes) / {height,width} (resize)
        DO → agent : EVENT_PTY_DATA{ptySessionId,data} / EVENT_PTY_RESIZE{ptySessionId,height,width}
        agent → DO : EVENT_PTY_DATA{ptySessionId,data(bytes)}  → DO → browser : BINARY frame
   close / done : EVENT_PTY_DONE{ptySessionId}  both directions
```
- Browser-facing framing is unchanged from today: client→server **JSON text**
  `{data}`/`{height,width}`; server→client **binary** (`read-write-xterm.tsx`). Echo
  `Sec-WebSocket-Protocol`.
- A per-`ptySessionId` router inside the DO bridges browser-WS ⇄ agent-WS frames,
  replacing `ShellPTYMgr`. `height/width` resize and `done=true` carry over directly.
- Must not hibernate during an active PTY session; ordered binary chunks; an explicit
  `EVENT_PTY_DONE` rather than relying on transport close.

New events: `EVENT_PTY_DATA`, `EVENT_PTY_RESIZE`, `EVENT_PTY_DONE`
(`EVENT_START_PTY_CONNECT` already exists).

## 8. Unary RPCs → plain HTTP (no DO)

`PullClientConfig`, `PullServerConfig`, `FRPCAuth`, `PushProxyInfo`,
`ListClientWorkers`, `ListClientWireGuards`, `ReportWireGuardRuntimeInfo` have no
stream/session — implement as Hono `POST /agent/<rpc>` endpoints (protobuf body),
backed by D1. Auth = `ClientBase`/`ServerBase` secret check (timing-safe vs
`connect_secret`). `PullClientConfig`/`PullServerConfig` optionally bump
`last_seen_at`. These do not need the DO at all.

## 9. Agent transport addition (Go side, later phase)

Localized change, no business logic touched (`services/clientrpc`, `services/rpc/master.go`,
`conf/helper.go`):
1. New `conf.Scheme` value `dows` (DO WebSocket).
2. New transport in `services/clientrpc`: open a WS to
   `wss://<worker-host>/agent/connect?id=<id>&type=client|server`, send the register
   `ClientMessage`, then loop: read `ServerMessage` frames → existing
   `HandleServerMessage` dispatch → send `ClientMessage` reply (stamp `clientId`/
   `sessionId` from the request, exactly as `runCLientRpcHandler` does today).
3. Frame each message as one WS message = marshaled `pb.ServerMessage`/`pb.ClientMessage`
   (binary) — `proto.Marshal/Unmarshal` already exist; `Data` is opaque.
4. Move unary calls to HTTP `fetch` against `/agent/*`.
5. PTY/stream-log: emit the new `EVENT_PTY_*` / `EVENT_STREAM_LOG_DATA` frames over
   the same WS instead of opening separate streams.
6. Drop `GetClientCert`/mTLS for this scheme (edge TLS + secret auth). Replace
   `peer.FromContext` addr with the CF connecting-IP header echoed by the DO.

Existing event→handler tables to preserve verbatim:
- **server agent:** UPDATE_FRPS→UpdateFrpsHander, REMOVE_FRPS→RemoveFrpsHandler,
  START/STOP_STREAM_LOG, START_PTY_CONNECT→StartPTYConnect, PING→inline PONG(version),
  default→EVENT_ERROR.
- **client agent:** UPDATE_FRPC, REMOVE_FRPC, START_FRPC, STOP_FRPC,
  START/STOP_STREAM_LOG, START_PTY_CONNECT, GET_PROXY_INFO→GetProxyConfig,
  CREATE/REMOVE_WORKER, GET_WORKER_STATUS, INSTALL_WORKERD,
  CREATE/DELETE/UPDATE/RESTART_WIREGUARD, GET_WIREGUARD_RUNTIME_INFO, UPGRADE_FRPP,
  PING→inline PONG(version), default→EVENT_ERROR.

## 10. Open questions
- **Hibernation vs awaited calls:** confirm an outstanding awaited promise reliably
  pins the DO, or persist minimal `pending` metadata to DO storage and reject on wake.
- **Shadow clients:** `PullClientConfig` returns multiple `client_ids` for shadowed
  clients — do shadow agents open their own control WS (own DO) or ride the origin's?
  Affects DO instancing.
- **Framing cutover:** ship binary `pb` framing in Phase 2 or keep JSON? (Skeleton is
  JSON.)
- **Register at upgrade vs in-band:** authenticate the HTTP upgrade (needs id+secret
  as query/header) vs trust only the first register frame.
- **Stream-log base64:** keep base64 line framing (matches today) or move to raw binary.
