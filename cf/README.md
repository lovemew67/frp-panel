# frp-panel Master on Cloudflare Workers

TypeScript reimplementation of the frp-panel **Master** control plane —
**Hono** REST API + **D1** persistence + a **Durable Object** for the long-lived
agent connection. Coexists with the Go code; the Go `server`/`client` agents are
unchanged (only their control transport moves to the DO later).

> Design docs: [`../docs/cf/01-architecture-and-migration-plan.md`](../docs/cf/01-architecture-and-migration-plan.md)
> and [`../docs/cf/02-do-control-protocol.md`](../docs/cf/02-do-control-protocol.md).
> Schema: [`migrations/0001_init.sql`](./migrations/0001_init.sql).

## Layout

```
cf/
├─ wrangler.jsonc          # bindings: ASSETS, DB (D1), AGENT_HUB (DO), cron, vars
├─ migrations/0001_init.sql# full D1 DDL (15 tables, translated from GORM models)
├─ scripts/gen-proto.sh    # idl/*.proto → src/pb/ via protobuf-ts (shared w/ frontend)
└─ src/
   ├─ index.ts             # Worker entry: route /api,/auth,/agent → Hono; else ASSETS; cron; DO export
   ├─ env.ts               # bindings + config (subset of conf.Config)
   ├─ codec.ts             # inner-payload (de)serialization boundary (JSON now; pb later)
   ├─ events.ts            # Event enum (idl/rpc_master.proto) + new DO multiplex events
   ├─ cron.ts              # daily proxy-stats rollup (replaces gocron 03:00 job)
   ├─ http/
   │  ├─ app.ts            # typed Hono (Bindings=Env, Variables={claims,user,scope})
   │  └─ envelope.ts       # {code,msg,body} envelope + RespCode (the load-bearing contract)
   ├─ auth/
   │  ├─ jwt.ts            # HS256, Go-compatible key derivation, claims
   │  └─ password.ts       # bcrypt(cost 14) + timing-safe compare
   ├─ middleware/auth.ts   # jwtAuth → authCtx → rbac  (+ sliding token refresh)
   ├─ db/                  # D1 query layer (users, clients, servers) + scope/soft-delete helpers
   ├─ do/                  # AgentHub DO: register, callAgent correlation, ping, keepalive; frames; stub
   └─ routes/              # auth, user, platform, client, server, frpc, frps, proxy, worker, wg, agent, stream
```

## What's implemented in this skeleton (Phase 0)

End-to-end, demonstrating every seam:
- **Contract:** `{code,msg,body}` envelope, HTTP-200-always, `x-set-authorization`
  refresh, `?token`/cookie/Bearer extraction, `TraceID`.
- **Auth:** HS256 JWT (jose), bcrypt verify (bcryptjs), the 3-stage middleware, the
  `permissions` regex RBAC (casbin dropped).
- **DB reads/writes:** `auth/login`,`/register`,`/logout`; `user/get`,`/sign-token`;
  `platform/baseinfo`,`/clientsstatus`; `client/get`,`/list`,`/init`,`/delete`,`/upgrade`;
  `server/get`,`/list`.
- **Control path (DO):** `frpc/start|stop|update|delete`, `frps/update|delete`,
  `client/upgrade` push events through the per-agent `AgentHub`. The DO does the
  register handshake, `session_id` correlation (`callAgent`), ping/RTT, and a keepalive alarm.
- **Agent transport:** `GET /agent/connect` WebSocket → DO; `POST /agent/pull_client_config` (secret-auth).
- **frps webhook** `POST /auth`; **cron** daily-stats rollup.

Everything else (`proxy/*`, `worker/*`, `wg/*`, `server/init|delete`, `user/update`,
the unary `agent/*` RPCs, and the `/log` SSE + `/pty` WS bridges) is **routed and
authorized** but returns a clean `not implemented` envelope, with TODOs pointing at
the Go source. See the phase plan in the migration doc.

## Setup

```bash
cd cf
npm install
npm run gen:proto                       # idl/*.proto → src/pb (needs protoc)
npx wrangler d1 create frp-panel        # paste database_id into wrangler.jsonc
npm run migrate:local                   # apply migrations/0001_init.sql to local D1

# JWT key (decision: DERIVE). Set MASTER_API_HOST/MASTER_API_PORT vars (in
# wrangler.jsonc) to the prior Go master values, then put the global secret:
npx wrangler secret put APP_GLOBAL_SECRET   # key = hex(sha1("$HOST:$PORT:$SECRET"))

# frontend (served by ASSETS):
( cd ../www && pnpm install && pnpm build )   # produces www/out

npm run typecheck
npm run dev                             # wrangler dev (http://localhost:8787)
npm run deploy
```

For local frontend dev against this Worker, point `www/next.config.js`'s
`/api/*` rewrite at `http://localhost:8787`.

## Connect a real frpc/frps agent (dows transport)

The Go agents gain a `dows`/`dowss` RPC scheme that speaks the DO's JSON control
protocol directly (no gRPC). Build the Go binary and point the agent at the Worker:

```bash
# client (frpc) agent
frp-panel client -s <CLIENT_SECRET> -i <CLIENT_ID> \
  --rpc-url dowss://<worker-host> \
  --api-url https://<worker-host>
# server (frps) agent: same, but the server subcommand
```

- `--rpc-url dowss://host` → the control WebSocket at `wss://host/agent/connect`
  (use `dows://` for plaintext local dev against `wrangler dev`).
- `--api-url https://host` → unary RPCs (`/agent/pull_client_config`, etc.).
- TLS is terminated at Cloudflare's edge; the agent authenticates with its
  `ConnectSecret` in the register frame (no mTLS / `auth/cert` needed on this path).

Implemented agent-side: `services/rpc/dows.go` (`dowsMasterClient` + `dowsStream`),
scheme wired in `services/rpc/master.go`, schemes in `conf/helper.go`. Control stream
+ PullConfig work today; stream-log/PTY over dows is Phase 3.

## Status vs the Go Master (parity notes)

- **Wire format:** the Worker reuses **protobuf-ts** (same lib as the frontend) so
  request/response JSON is byte-compatible. The skeleton handlers build response
  bodies as plain protobuf-ts-shaped objects; once `gen:proto` runs you can swap to
  `Msg.toJson()`/`fromJson()` for full validation.
- **Casbin** is intentionally dropped (it is initialized but never enforced in the Go
  request path).
- **mTLS / GetClientCert** is retired on the DO path (edge TLS + ConnectSecret).
- **Out of scope** (stay in the Go agent / external): embedded frps, h2c mux, fx DI,
  workerd/WireGuard/PTY *execution*, OTA *execution*. The Master still routes/persists
  for those features.

## Verify before locking the schema

Dump a live migrated Go sqlite (`sqlite3 data.db .schema`) and confirm: the two GORM
join-table column names (`user_group_memberships`, `worker_clients`) and the exact
column order in composite UNIQUE indexes (notably `endpoints`). See the open
questions in `migrations/0001_init.sql` and the migration doc §10.
