# frp-panel Master → Cloudflare Workers: Architecture & Migration Plan

> Scope (agreed): rewrite **only the Master** (control plane) to run on Cloudflare
> Workers — Hono REST API, Cloudflare D1 persistence, Durable Objects for the
> long-lived agent connection. The Go **server (frps)** and **client (frpc)**
> agents stay as-is; only their control transport (gRPC → DO WebSocket) changes,
> in a later phase. The existing `www/` frontend must keep working **unchanged**.
>
> This document is the result of a full reverse-engineering pass over the current
> Go Master. File:line references point at the authoritative source.

---

## 0. TL;DR of what the Master actually is

The Master is two servers fused onto one (multiplexed) port:

1. A **gin REST API** under `/api/v1/*` plus a root `POST /auth` webhook, that the
   `www/` SPA drives (`biz/master/handler.go:29`). Bodies are protobuf-ts JSON;
   responses are wrapped in a `{code,msg,body}` envelope.
2. A **gRPC service `Master`** (`idl/rpc_master.proto`) whose core is one
   long-lived bidirectional stream `ServerSend(stream ClientMessage) returns
   (stream ServerMessage)`. Agents register on it and the Master pushes `Event`s
   (START_FRPC, CREATE_WORKER, START_PTY_CONNECT, …); replies are correlated by
   `session_id`. Plus a handful of unary/streaming RPCs (PullConfig, PushProxyInfo,
   PushStreamLog, PTYConnect).

Persistence is GORM over SQLite (default), 15 business tables + an (unused)
`casbin_rule`. Auth is an HS256 JWT carrying a `permissions` claim that is
regex-matched against `method`+`path`; casbin is initialized but **never enforced
in the request path**.

The whole thing is one Go binary started via uber/fx; the Master process also runs
an **embedded internal frps** — which is out of scope here (it cannot run on a Worker).

---

## 1. Target topology on Cloudflare

```
                          ┌────────────────────────── Cloudflare ───────────────────────────┐
   browser (www/ SPA) ───▶│  Worker (Hono)                                                   │
     POST /api/v1/*        │   ├─ /api/v1/*  REST (envelope, JWT+RBAC)  ──▶  D1 (SQLite)      │
     GET  /api/v1/log      │   ├─ /auth      frps webhook (plain JSON)                        │
     WS   /api/v1/pty/:id  │   ├─ static assets  (www/out, SPA fallback)                      │
                           │   └─ on control/PTY/log → Durable Object stub                    │
                           │                                                                  │
   frpc/frps agents  ─────▶│  Durable Object  "AgentHub"  (1 per agent id)                    │
     WS  /agent/connect    │   ├─ hibernatable WebSocket  ◀──── pb ServerMessage/ClientMessage│
     POST /agent/pull_*    │   ├─ session_id ⇄ promise correlation (callAgent)                │
                           │   └─ alarms: keepalive ping, lastSeen → D1                       │
   (unary RPCs)  ─────────▶│  Hono /agent/* HTTP endpoints  ──▶  D1                           │
                           │                                                                  │
                           │  Cron Trigger  "0 3 * * *"  → CollectDailyStats → D1             │
                           └──────────────────────────────────────────────────────────────────┘
```

One Worker script holds: the Hono app, the static assets binding, the `AgentHub`
Durable Object class, and a scheduled (cron) handler. One D1 database. Same origin
for API + assets ⇒ **no CORS**.

### What maps, what changes, what is dropped

| Concern | Today (Go) | Cloudflare target |
|---|---|---|
| REST routing | gin `/api/v1` | Hono, identical paths (`src/routes/*`) |
| Wire format | protobuf-ts JSON ↔ `{code,msg,body}` envelope | **reuse protobuf-ts** → byte-compatible |
| Persistence | GORM + sqlite (15 tables) | D1 + thin query layer (`src/db`) |
| Long connection | gRPC `Master.ServerSend` bidi stream | `AgentHub` DO + WebSocket, same `pb` frames |
| Req/resp correlation | `ClientRecvMap[session_id]→chan` | `Map<sessionId, {resolve,reject,timer}>` in DO |
| Unary RPCs (PullConfig…) | gRPC unary | plain Hono HTTP+protobuf, D1-backed |
| Online/ping | live `EVENT_PING` RTT + in-mem map | DO holds-socket = online; ping as DO method; alarm keepalive |
| Stream log | control event + separate `PushStreamLog` stream | single agent WS multiplexed (`EVENT_STREAM_LOG_DATA`) → SSE |
| PTY | separate `PTYConnect` bidi stream | multiplex over the agent WS by `ptySessionId` |
| Auth | HS256 JWT + `permissions` regex | identical (jose + bcryptjs) |
| RBAC (casbin) | initialized, **unused** | **dropped** |
| TLS/mTLS cert | self-signed CA in DB | dropped (TLS at edge; secret = app auth) |
| Static UI | `//go:embed out` + gin static | Workers Static Assets, SPA fallback |
| Cron daily stats | gocron `0 0 3 * * *` | Workers Cron Trigger `0 3 * * *` |
| Embedded frps, h2c mux, fx DI, workerd/wg/pty execution | in-process | **out of scope** (stays in Go agent / external) |

---

## 2. The compatibility contract (must be byte-faithful)

Source of truth: `www/api/http.ts`, `common/result.go`, `common/response.go`,
`common/request.go`, `middleware/jwt.go`.

### 2.1 Request
- `POST {/api/v1}/<group>/<action>` (two GETs: `/platform/baseinfo`, `/auth/logout`).
- Body = `Req.toJson(req)` from **protobuf-ts 2.9.3** → camelCase keys, `bytes`
  as base64, `int64` as **string**, enums as **string names**. Empty body = `{}`.
- `Content-Type: application/json`. (Go also accepts `application/x-protobuf`; the
  browser never uses it. Keep JSON-only for browser routes; accept both on
  `/auth/cert`, `/auth/login` since agents/CLI may post protobuf.)
- Headers: `Authorization: Bearer <jwt>` (always), `x-client-request-id: <uuid>` (ignored).

### 2.2 Response — the load-bearing envelope
**HTTP status is ALWAYS 200** for JSON API responses, success *and* error.
The frontend's axios interceptor throws `res.data.msg` when `res.data.code != 200`.

```jsonc
// success
{ "code": 200, "msg": "success", "body": <Resp.toJson()> }
// handler/validation error
{ "code": 500, "msg": "<error string>", "body": <partial proto or omitted> }
// unauthorized
{ "code": 401, "msg": "<error string>" }            // body omitted
```
- `Result` uses `omitempty` (`common/result.go:7`): omit `code:0`, empty `msg`,
  null `body`. Match that.
- Inside `body`, the **domain** status lives in `body.status = {code:<RespCode>, message}`.
  `RespCode` is emitted as its **string name** by protobuf-ts (`RESP_CODE_SUCCESS`,
  `RESP_CODE_INVALID`, `RESP_CODE_UNAUTHORIZED`, …). Components check
  `res.status.code === RespCode.SUCCESS`. Set `RESP_CODE_SUCCESS` on success.
- `common.User` proto uses **PascalCase** field names (`UserID`, `TenantID`,
  `UserName`, …) — protobuf-ts keeps them verbatim. Replicate exactly.
- `bytes` fields are base64 (e.g. `GetClientCertResponse.cert`,
  `UpdateFRPC/FRPSRequest.config`, `Create/UpdateProxyConfigRequest.config`).

> **Why protobuf-ts reuse wins:** the frontend already (de)serializes with
> protobuf-ts. If the Worker uses the *same generated `MessageType`* for
> `fromJson`/`toJson`, the wire shape is identical by construction. (Note: the Go
> Master historically emits `encoding/json` snake_case in `body`; protobuf-ts
> `fromJson` accepts both snake_case and camelCase, so emitting protobuf-ts
> camelCase is safe.)

### 2.3 Auth headers
- Accept token from, in order: `?token=` query → cookie (`APP_COOKIE_NAME`,
  default `frp-panel-cookie`) → `Authorization: Bearer`.
  (`/log` and `/pty` are reached by `EventSource`/`WebSocket` which **cannot** set
  the Bearer header — they rely on the cookie or `?token=`. The Worker MUST set the
  auth cookie for these to work.)
- On every authenticated response, re-issue a rolling JWT via **both**
  `Set-Cookie` and header `x-set-authorization: <jwt>` (lowercase, no `Bearer `).
  The login response MUST carry `x-set-authorization` (the client stores that, not
  `body.token`).
- Emit `TraceID` header (parity, optional).

### 2.4 Streaming
- `GET /api/v1/log?id=<clientId>&pkgs=<csv>` → `Content-Type: text/event-stream`,
  chunked, each line = base64 log string + `\r\n`. Headers: `Cache-Control:no-cache`,
  `Connection:keep-alive`, `Access-Control-Allow-Origin:*`, `Content-Encoding:none`.
  Client uses `fetch`+ReadableStream (not `EventSource`) in `www/lib/stream.ts`.
- `GET /api/v1/pty/:clientID?height=<r>&width=<c>` → WebSocket. Client→server: JSON
  text frames `{data}` / `{height,width}`. Server→client: **binary** frames. Echo
  `Sec-WebSocket-Protocol` (`www/components/base/read-write-xterm.tsx`).

### 2.5 Static + SPA fallback
- Serve `www/out` (Next.js `output:'export'`). Workers Static Assets with
  `not_found_handling = "single-page-application"` reproduces the gin NoRoute
  `.html`/`index.html` fallback (`biz/master/static.go:31`). Route `/api/*`, `/auth`,
  and the agent/ws endpoints to the Worker; everything else → assets.

---

## 3. The full REST surface to reproduce

Reproduce `biz/master/handler.go:29` 1:1. Auth groups:

- **Unauthenticated:** `POST /auth` (frps webhook, *not* enveloped),
  `POST /api/v1/auth/cert`, `POST /api/v1/auth/login`, `POST /api/v1/auth/register`,
  `GET /api/v1/auth/logout`.
- **Authenticated** (`JWT → AuthCtx → RBAC`):
  - `user`: `POST /get|/update|/sign-token`
  - `platform`: `GET /baseinfo`, `POST /clientsstatus`
  - `client`: `POST /get|/init|/delete|/list|/install_workerd|/upgrade`
  - `server`: `POST /get|/init|/delete|/list`
  - `frpc`: `POST /update|/delete|/stop|/start`
  - `frps`: `POST /update|/delete`
  - `proxy`: `POST /get_by_cid|/get_by_sid|/list_configs|/create_config|/update_config|/delete_config|/get_config|/start_proxy|/stop_proxy`
  - `worker`: `POST /get|/status|/create|/list|/remove|/update|/redeploy|/create_ingress|/get_ingress`
  - `wg`: `POST /network/{create,delete,update,get,list,topology}`, `/endpoint/{create,delete,update,get,list}`, `/link/{create,delete,update,get,list}`, `/{create,delete,update,restart,get,list}`, `/runtime/get`
  - `GET /pty/:clientID` (WS), `GET /log` (SSE)

**Endpoints that push a control Event to an agent** (these need the DO):
UPDATE/REMOVE/START/STOP_FRPC, UPDATE/REMOVE_FRPS, CREATE/REMOVE_WORKER,
GET_WORKER_STATUS, INSTALL_WORKERD, UPGRADE_FRPP, GET_PROXY_INFO,
CREATE/UPDATE/DELETE/RESTART/GET_WIREGUARD_RUNTIME_INFO, START/STOP_STREAM_LOG,
START_PTY_CONNECT. **Pure DB reads** (get/list/get_config) need no DO.

Note: `start_proxy`/`stop_proxy` do **not** push a dedicated event — they mutate
`proxy_config` + the client config and then call the shared UpdateFRPC path which
pushes `EVENT_UPDATE_FRPC`. Preserve this DB-write-then-push ordering
(`biz/master/proxy/*`, `biz/master/client/start_client.go:45`).

---

## 4. Auth & RBAC port (crypto must match existing data)

Source: `middleware/{jwt,auth,rbac}.go`, `utils/jwt.go`, `utils/hash.go`,
`conf/helper.go:27`, `biz/master/auth/*`, `biz/master/user/sign_token.go`.

Non-negotiable primitives:
1. **JWT = HS256.** Pin the alg (the Go `ParseToken` does not — close that gap).
2. **JWT key derivation — DECIDED: derive (keep existing tokens valid).** Go uses
   `hex(sha1("${APIHost}:${APIPort}:${GlobalSecret}"))` — the 40-char lowercase-hex
   string's UTF-8 bytes are the HMAC key (do **not** re-hash). The Worker derives the
   same from **configured** `MASTER_API_HOST:MASTER_API_PORT:APP_GLOBAL_SECRET` (vars +
   secret), NOT the request host, so the key is byte-identical to the Go master and
   existing tokens verify. Set `MASTER_API_HOST`/`MASTER_API_PORT` to the prior Go
   values. (A standalone `JWT_SECRET` is still honored as an override if ever set.)
3. **Passwords = bcrypt cost 14.** Must verify existing hashes → use `bcryptjs`
   (standard bcrypt; compatible with Go `golang.org/x/crypto/bcrypt`). Do NOT switch
   to PBKDF2/argon (invalidates all passwords).
4. **Agent `ConnectSecret` + user `Token`** = random uuid v4, plain equality →
   use timing-safe compare.

Claims to preserve verbatim: `x-vaala-userid` (int), `exp`, `iat`, `permissions`
(JSON array of `{method, path}`). Login mints wildcard `[{"*","*"}]`; `sign-token`
mints the caller-supplied subset with caller-supplied `expires_in`. (Today there is
**no** subset validation on sign-token; replicate or tighten as a documented choice.)

Middleware chain (Hono), applied to the post-`/auth` `/api/v1` group:
1. **jwt**: extract (query→cookie→Bearer), verify HS256, copy claims to context;
   if `now + CookieAge/2 >= exp`, re-sign + set `x-set-authorization` + `Set-Cookie`.
2. **authCtx**: load user row from D1 by `user_id`; reject (401 envelope) if missing
   or `status == 2` (BANED); stash entity.
3. **rbac**: for each `{method,path}` in `permissions`, allow if
   `(method === '*' || method === reqMethod) && (path === '*' || new RegExp(path).test(reqPath))`.
   **Unanchored** regex (matches Go `regexp.MatchString`). Empty perms → deny
   (envelope `code:500`, `body.status.code = RESP_CODE_INVALID`, `msg "user has no permission"`).

Tenant scoping is **data-layer**, not middleware: every business query adds
`WHERE user_id = ? AND tenant_id = ?` from the loaded user (`tenant_id` is 0 for all
existing rows). Admin-prefixed queries bypass scoping. There is no DB-level RLS — a
`scoped(user)` query helper enforces it (`src/db/scope.ts`).

Bootstrapping behaviors to keep: register gated by `APP_ENABLE_REGISTER` unless zero
users exist; first user auto-promoted to admin; login auto-promotes the sole user to
admin (`biz/master/auth/{register,login}.go`).

`POST /auth` (frps webhook) is its own contract: plain JSON `plugin.Request`
(`content.user`, `content.metas.token`) in, plain JSON `{reject, reject_reason,
unchange}` out, real HTTP 400/500 on error — **not** the envelope. Validates the
user's per-row uuid `Token`.

Dropped: casbin entirely. Likely-dead Go branches (the inverted `AuthAdmin`, the
`uid==1` branch in `AuthCtx`) are not replicated; documented in
`docs/cf/02-do-control-protocol.md` open-questions.

---

## 5. Persistence → D1

Full DDL: [`cf/migrations/0001_init.sql`](../../cf/migrations/0001_init.sql).
15 business tables (casbin_rule dropped):
`users, user_groups, user_group_memberships, clients, servers, proxy_config,
proxy_stats, history_proxy_stats, workers, worker_clients, certs, wireguards,
networks, endpoints, wireguard_links`.

Rules applied (from `models/*` + `services/dao/*`):
- Type map: string→TEXT, int/uint*→INTEGER, bool→INTEGER(0/1), time→TEXT(RFC3339),
  `[]byte`→BLOB, GORM `JSON[T]`/`GormArray[T]`→TEXT (json).
- PKs: `gorm.Model` tables → `id INTEGER PRIMARY KEY AUTOINCREMENT`; natural string
  PKs for `clients.client_id`, `servers.server_id`, `workers.id`, `user_groups.group_id`;
  `users.user_id` is an **app-assigned** INTEGER PK (user 1 = admin; do not rely on rowid);
  `proxy_stats.proxy_id` legacy autoincrement.
- Composite uniques reproduced exactly: `user_groups(group_name,tenant_id)`;
  `wireguards(client_id,name)`, `(client_id,listen_port)`, `(client_id,ws_listen_port)`;
  `endpoints(client_id,host,port,type)` — note the legacy 3-col
  `idx_client_id_host_port` is intentionally **not** created.
- GORM column-name quirks kept: `WireGuardID→wire_guard_id`,
  `FromWireGuardID→from_wire_guard_id`, `WsListenPort→ws_listen_port`,
  `ConfigContent→config_content`, `OriginClientID→origin_client_id`.
- **Soft delete:** keep `deleted_at` columns; mutations hard-delete (the Go DAO
  already uses `.Unscoped()` everywhere); reads append `AND deleted_at IS NULL`
  (centralized in the query helper).
- Patterns to fix for D1: drop `clause.Locking` (`SELECT … FOR UPDATE`,
  `dao/proxy.go:260`) — D1 serializes writes; replace `CreateInBatches` /
  long transactions with `db.batch()`; the in-memory `:memory:` "ram" DB and
  freecache have no D1 analog → DO storage / KV / per-isolate Map.

Seed at first deploy: admin `users.user_id=1`; a `servers` row `server_id='default'`
owned by user 1 with a random uuid `connect_secret` (replaces `InitDefaultServer`).
The self-signed CA `certs` row is **not** needed if mTLS is retired (recommended).

> The exact column names of the two GORM join tables and the precise column order in
> composite uniques should be verified against a live `sqlite3 .schema` dump from a
> migrated Go DB before locking the DDL (see open questions in the schema file).

---

## 6. The long connection → `AgentHub` Durable Object

Full spec: [`docs/cf/02-do-control-protocol.md`](./02-do-control-protocol.md).
Essentials:
- **One DO instance per agent**, `idFromName("client:"+id)` / `"server:"+id`
  (namespaced to avoid the shared `ClientsManager` id collision). A single global DO
  would serialize all agents — avoid it.
- **WebSocket Hibernation API** (`state.acceptWebSocket`), identity carried via
  `ws.serializeAttachment({id,type})`. Pending-request maps and RTT timers do **not**
  survive hibernation — keep the DO awake while a request is outstanding and reject
  orphans on wake.
- **Framing:** one logical message per WS frame. The production-recommended wire is
  binary `pb.ServerMessage` / `pb.ClientMessage` (reuse the existing protos — `Data`
  is opaque already-marshaled bytes). The skeleton ships a **JSON** frame
  (`{dir,event,clientId,sessionId,secret,data(base64)}`) for buildability and easy
  debugging; switching to binary protobuf is a localized change.
- **Register handshake:** first inbound frame must be `EVENT_REGISTER_CLIENT/SERVER`
  with `clientId`+`secret`; the DO validates `secret` against the D1 row (timing-safe),
  echoes the register event, and marks the socket live — mirroring
  `services/master/grpc_server.go:164`.
- **Correlation:** `Map<sessionId,{resolve,reject,timer}>`; REST handler →
  `stub.callAgent(event, dataBytes)` → DO generates uuid `sessionId`, sends
  `ServerMessage`, awaits with a **30s timeout** (the Go code blocks forever — improved).
- **Online/ping:** liveness = DO holds an accepted socket; `EVENT_PING/PONG` as a DO
  method for RTT + `ClientVersion`; a DO **alarm** does periodic keepalive and writes
  `last_seen_at` to D1 so `GetClientsStatus` can answer without waking every agent.
- **Stream-log:** collapse the two Go channels into the single agent WS
  (`EVENT_STREAM_LOG_DATA{logSessionId,line}`) and fan to the browser SSE response.
- **PTY:** multiplex over the single agent WS by `ptySessionId`
  (`PTY_DATA/PTY_RESIZE/PTY_DONE`), replacing the separate `PTYConnect` stream and
  `ShellPTYMgr`.
- **Free win:** a DO is single-threaded, so `ws.send()` is serialized — the latent
  concurrent-`Send`-to-one-gRPC-stream race in the Go code disappears.

Unary RPCs (`PullClientConfig`, `PullServerConfig`, `FRPCAuth`, `PushProxyInfo`,
`ListClientWorkers`, `ListClientWireGuards`, `ReportWireGuardRuntimeInfo`) become
plain Hono HTTP+protobuf endpoints under `/agent/*`, backed by D1, auth =
`ClientBase`/`ServerBase` secret check. They don't touch the DO (optionally bump
`last_seen_at`).

---

## 7. The agent transport swap (later phase — design only)

The agents already speak **gRPC-over-WebSocket** today (`utils/wsgrpc` + scheme
`ws`/`wss`, dial `wss://host/wsgrpc`). But a DO/Worker **cannot** terminate HTTP/2 +
gRPC framing, so we do **not** reuse wsgrpc framing. Instead:

- Add one new `conf.Scheme` (e.g. `dows`) + a transport in `services/clientrpc` that
  opens a WebSocket to the DO and sends/receives **length-delimited `pb.ServerMessage`/
  `pb.ClientMessage`** (one per frame). Keep `registClientToMaster` (register
  handshake) and `runCLientRpcHandler` (dispatch loop) **verbatim**.
- All business logic is untouched — `HandleServerMessage` tables, `WrapperServerMsg`,
  and every per-event handler operate on `pb.*` structs, not on the wire
  (`biz/{client,server}/rpc_handler.go`, `services/app/helper.go:42`).
- Move the unary RPCs (PullConfig etc.) to plain HTTP `fetch` against `/agent/*`,
  leaving only the control stream (+ PTY + stream-log multiplexed) on the WS.
- Retire transport mTLS (`GetClientCert`); rely on Worker edge-TLS + the
  `ClientId`+`ConnectSecret` app-layer auth (the `ws/wss` branch already supports
  insecure transport creds).
- `ClientsManager.ClientAddr` (gRPC `peer.FromContext`) → CF connecting-IP header.

Estimated agent change: **one new transport file + one scheme enum**, no business
logic. (See `docs/cf/02-do-control-protocol.md §Agent transport`.)

---

## 8. Build, deploy, codegen

- **Workspace:** new `cf/` directory, coexisting with the Go code. Nothing in the Go
  tree is deleted in this phase.
- **wrangler** (`cf/wrangler.jsonc`): `main=src/index.ts`, `compatibility_flags:
  ["nodejs_compat"]`, `assets {directory:"../www/out", binding:"ASSETS",
  not_found_handling:"single-page-application"}`, `d1_databases [{binding:"DB"}]`,
  `durable_objects` (AGENT_HUB → `AgentHub`, with a migration tag), `[vars]` for cookie
  config + `APP_ENABLE_REGISTER`, `triggers.crons ["0 3 * * *"]`. Secrets via
  `wrangler secret put JWT_SECRET` (and/or `APP_GLOBAL_SECRET`).
- **Env mapping:** keep `APP_COOKIE_*`, `APP_ENABLE_REGISTER`, `MASTER_API_HOST/SCHEME`
  (now derived from the request URL); **drop** all `*_PORT`, `DB_TYPE/DB_DSN`
  (→ D1 binding), `MASTER_RPC_*`, `SERVER_API_PORT`, and every `CLIENT_*`/workerd var
  (agent-only).
- **Codegen:** `idl/*.proto` stays the single source of truth. `cf/scripts/gen-proto.sh`
  runs `protoc --ts_out cf/src/pb -I idl idl/*.proto` (protobuf-ts) — generating
  **all** messages incl. `rpc_master` (which `www/lib/pb` lacks). Both the Worker and
  the frontend consume protobuf-ts types from `idl`. No Go codegen on the Worker path.
- **Frontend:** unchanged build (`pnpm build` → `www/out`); only the dev rewrite
  target changes (`/api/* → http://localhost:8787` wrangler dev).

---

## 9. Phased delivery

- **Phase 0 (this PR):** `cf/` scaffold — wrangler config, D1 migration (full DDL),
  Hono app with the complete route table + envelope + JWT/AuthCtx/RBAC middleware,
  D1 query layer + tenant scoping, the `AgentHub` DO (register + correlation + ping),
  representative handlers wired end-to-end (login, register, client list/init,
  frpc start → DO), this design set. Deployable skeleton; remaining handlers are
  clearly-marked stubs that still route + authorize correctly.
- **Phase 1 — Read path:** implement all pure-DB endpoints (user, platform/baseinfo,
  client/server/proxy/worker/wg get+list) against D1; verify the existing SPA renders
  with zero changes.
- **Phase 2 — Control path:** implement mutating endpoints that push events through
  the DO (frpc/frps/worker/wg create/update/delete/start/stop), plus the unary
  `/agent/*` HTTP endpoints. Add the **agent `dows` transport** so a real frpc/frps
  can connect to the DO.
- **Phase 3 — Streaming:** `/log` SSE and `/pty/:id` WebSocket through the DO
  (stream-log + PTY multiplexed over the agent WS).
- **Phase 4 — Cutover:** cron daily-stats, seed/migration of existing data
  (import the Go sqlite into D1), token strategy decision (`JWT_SECRET`), production
  wrangler deploy, decommission the Go Master HTTP/gRPC while agents repoint to the DO.

## 10. Decisions (resolved 2026-06-03) + remaining
Resolved by the maintainer:
- **JWT key: DERIVE** `hex(sha1(host:port:secret))` from configured env (keep existing
  tokens valid). ✔ implemented in `cf/src/auth/jwt.ts`.
- **DO framing: JSON** (skeleton wire) for now; binary `pb` is a later optimization. ✔
- **Soft delete: KEEP** `deleted_at` columns + `AND deleted_at IS NULL` on reads. ✔
- **Clean start:** no data migration from the Go sqlite; the DDL is authoritative, so
  the GORM join-table / composite-unique "verify against a live dump" caveat is moot.
  (The DDL still reproduces the Go shapes faithfully.) ✔

Resolved 2026-06-04:
- **`sign-token` subset enforcement — DECIDED: enforce.** The minted token's permissions
  must be dominated by the caller's own (method `*`/exact AND path `*`/exact), closing
  the Go privilege-escalation gap where a scoped-token holder could mint a broader token.
  The wildcard login token dominates everything, so normal users still sign any scope.
  See `cf/src/routes/user.ts` `sign-token`.
- **Tenant model — DECIDED: option A.** `user_id` is the SOLE isolation key.
  `tenant_id` is a vestigial constant-0 column, kept on every row + in the wire shape
  for parity and ANDed into queries as a harmless always-true `tenant_id = 0`, but with
  no isolation meaning. No tenant provisioning (option B). The existing `tenant_id = ?`
  conditions are intentionally left in place — ripping them out of ~45 security-critical
  queries is zero-behaviour churn. See `cf/src/db/client.ts` `UserScope`.
