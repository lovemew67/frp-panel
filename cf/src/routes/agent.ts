import type { Context } from 'hono'
import { newRouter, readBody, type AppEnv } from '../http/app'
import { ok, err, RespCode, status } from '../http/envelope'
import { agentStub } from '../do/stub'
import { validateClientSecret, childClientIds } from '../db/clients'
import { validateServerSecret } from '../db/servers'
import { getUserById, getUserByName } from '../db/users'
import { applyProxyStats } from '../db/proxy'
import { workersByClientId, type WorkerRow } from '../db/workers'
import { wireguardsByClientId, type WireGuardRow } from '../db/wireguard'
import { computePeers } from '../wg/peers'
import { timingSafeEqual } from '../auth/password'

/** WorkerRow -> common.Worker (for the agent to run via workerd). */
function toPbWorker(r: WorkerRow) {
  let socket: { name?: string; address?: string } | undefined
  try {
    socket = r.socket ? (JSON.parse(r.socket) as { name?: string; address?: string }) : undefined
  } catch {
    socket = undefined
  }
  return {
    workerId: r.id,
    name: r.name ?? '',
    userId: r.user_id ?? 0,
    tenantId: r.tenant_id ?? 0,
    socket,
    codeEntry: r.code_entry ?? '',
    code: r.code ?? '',
    configTemplate: r.config_template ?? '',
  }
}

/** WireGuardRow -> wireguard.WireGuardConfig (peers computed from the network links). */
function toPbWireGuard(r: WireGuardRow, peers: unknown[] = []) {
  const arr = (s: string | null): string[] => {
    try {
      const v = s ? JSON.parse(s) : []
      return Array.isArray(v) ? (v as string[]) : []
    } catch {
      return []
    }
  }
  return {
    id: r.id,
    clientId: r.client_id ?? '',
    userId: r.user_id ?? 0,
    tenantId: r.tenant_id ?? 0,
    interfaceName: r.name ?? '',
    privateKey: r.private_key ?? '',
    localAddress: r.local_address ?? '',
    listenPort: r.listen_port ?? 0,
    interfaceMtu: r.interface_mtu ?? 0,
    peers,
    advertisedEndpoints: [],
    dnsServers: arr(r.dns_servers),
    networkId: r.network_id ?? 0,
    tags: arr(r.tags),
    wsListenPort: r.ws_listen_port ?? 0,
    useGvisorNet: !!r.use_gvisor_net,
    adjs: {},
  }
}

/**
 * Agent-facing transport (NOT JWT-authenticated; agents use id+ConnectSecret):
 *   GET  /agent/connect           — control WebSocket, routed to the per-agent DO.
 *   POST /agent/pull_client_config — unary RPCs over HTTP+protobuf, backed by D1.
 * See docs/cf/02 §8/§9.
 */
export const agentRoutes = newRouter()

/** Control WebSocket upgrade → DO instance (named client:<id> / server:<id>). */
agentRoutes.get('/connect', (c) => {
  if (c.req.header('Upgrade') !== 'websocket') return c.text('expected websocket', 426)
  const id = c.req.query('id') ?? ''
  const type = c.req.query('type') === 'server' ? 'server' : 'client'
  if (!id) return c.text('missing id', 400)
  // The DO validates the ConnectSecret on the in-band REGISTER frame.
  return agentStub(c.env, type, id).fetch(c.req.raw)
})

function blobToString(b: ArrayBuffer | null): string {
  return b ? new TextDecoder().decode(new Uint8Array(b)) : ''
}

/** Unary: client polls its config (replaces gRPC PullClientConfig). */
agentRoutes.post('/pull_client_config', async (c) => {
  const body = await c.req
    .json<{ base?: { clientId?: string; clientSecret?: string } }>()
    .catch(() => ({}) as { base?: { clientId?: string; clientSecret?: string } })
  const clientId = body.base?.clientId ?? ''
  const secret = body.base?.clientSecret ?? ''
  const row = await validateClientSecret(c.env.DB, clientId)
  if (!row || !timingSafeEqual(secret, row.connect_secret)) {
    return err(c, 'invalid client credentials', { status: status(RespCode.UNAUTHORIZED, 'unauthorized') })
  }
  // best-effort liveness bump (mirrors the Go 30s poll touching last_seen)
  await c.env.DB.prepare('UPDATE clients SET last_seen_at = ? WHERE client_id = ?')
    .bind(new Date().toISOString(), clientId)
    .run()
  return ok(c, {
    status: status(RespCode.SUCCESS, 'ok'),
    client: {
      id: row.client_id,
      secret: row.connect_secret,
      config: blobToString(row.config_content),
      serverId: row.server_id ?? '',
      stopped: !!row.stopped,
      originClientId: row.origin_client_id ?? '',
      frpsUrl: row.frps_url ?? '',
      ephemeral: !!row.ephemeral,
      // shadow parent → child ids so the origin agent runs an frpc per child.
      clientIds: await childClientIds(c.env.DB, clientId),
    },
  })
})

/** Unary: server polls its config (replaces gRPC PullServerConfig). */
agentRoutes.post('/pull_server_config', async (c) => {
  const body = await readBody<{ base?: { serverId?: string; serverSecret?: string } }>(c)
  const serverId = body.base?.serverId ?? ''
  const secret = body.base?.serverSecret ?? ''
  const row = await validateServerSecret(c.env.DB, serverId)
  if (!row || !timingSafeEqual(secret, row.connect_secret)) {
    return err(c, 'invalid server credentials', { status: status(RespCode.UNAUTHORIZED, 'unauthorized') })
  }
  let frpsUrls: string[] = []
  try {
    frpsUrls = row.frps_urls ? (JSON.parse(row.frps_urls) as string[]) : []
  } catch {
    frpsUrls = []
  }
  return ok(c, {
    status: status(RespCode.SUCCESS, 'ok'),
    server: {
      id: row.server_id,
      secret: row.connect_secret,
      ip: row.server_ip ?? '',
      config: blobToString(row.config_content),
      comment: row.comment ?? '',
      frpsUrls,
    },
  })
})

/** Server pushes proxy traffic stats → persisted into proxy_stats (AdminUpdateProxyStats). */
agentRoutes.post('/push_proxy_info', async (c) => {
  const body = await readBody<{
    base?: { serverId?: string; serverSecret?: string }
    proxyInfos?: Array<{ name?: string; type?: string; todayTrafficIn?: number | string; todayTrafficOut?: number | string; firstSync?: boolean }>
  }>(c)
  const row = await validateServerSecret(c.env.DB, body.base?.serverId ?? '')
  if (!row || !timingSafeEqual(body.base?.serverSecret ?? '', row.connect_secret)) {
    return err(c, 'invalid server credentials', { status: status(RespCode.UNAUTHORIZED, 'unauthorized') })
  }
  const user = await getUserById(c.env.DB, row.user_id)
  await applyProxyStats(
    c.env.DB,
    { server_id: row.server_id, user_id: row.user_id, tenant_id: row.tenant_id },
    user?.user_name ?? '',
    body.proxyInfos ?? [],
  )
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})

/** Validate a ClientBase and return the row (or null). */
async function authClient(c: Context<AppEnv>, base?: { clientId?: string; clientSecret?: string }) {
  const row = await validateClientSecret(c.env.DB, base?.clientId ?? '')
  if (!row || !timingSafeEqual(base?.clientSecret ?? '', row.connect_secret)) return null
  return row
}

/** FRP multiuser auth (FRPCAuth): the requesting server validates a frp client login token. */
agentRoutes.post('/frpc_auth', async (c) => {
  const body = await readBody<{ user: string; token: string; base?: { serverId?: string; serverSecret?: string } }>(c)
  const srv = await validateServerSecret(c.env.DB, body.base?.serverId ?? '')
  if (!srv || !timingSafeEqual(body.base?.serverSecret ?? '', srv.connect_secret)) {
    return ok(c, { status: status(RespCode.UNAUTHORIZED, 'unauthorized'), ok: false })
  }
  const user = await getUserByName(c.env.DB, body.user ?? '')
  const valid = !!user && !!user.token && timingSafeEqual(body.token ?? '', user.token)
  return ok(c, { status: status(valid ? RespCode.SUCCESS : RespCode.INVALID, valid ? 'ok' : 'invalid token'), ok: valid })
})

/** Workers deployed to the calling client (so the agent runs them via workerd). */
agentRoutes.post('/list_client_workers', async (c) => {
  const body = await readBody<{ base?: { clientId?: string; clientSecret?: string } }>(c)
  const row = await authClient(c, body.base)
  if (!row) return err(c, 'invalid client credentials', { status: status(RespCode.UNAUTHORIZED, 'unauthorized') })
  if (row.stopped) return ok(c, { status: status(RespCode.NOT_FOUND, 'client stopped') })
  const workers = await workersByClientId(c.env.DB, row.client_id)
  return ok(c, { status: status(RespCode.SUCCESS, 'success'), workers: workers.map(toPbWorker) })
})

/** WireGuard configs for the calling client, with SPF-planned mesh peers. */
agentRoutes.post('/list_client_wireguards', async (c) => {
  const body = await readBody<{ base?: { clientId?: string; clientSecret?: string } }>(c)
  const row = await authClient(c, body.base)
  if (!row) return err(c, 'invalid client credentials', { status: status(RespCode.UNAUTHORIZED, 'unauthorized') })
  if (row.stopped) return ok(c, { status: status(RespCode.NOT_FOUND, 'client stopped') })
  const wgs = await wireguardsByClientId(c.env.DB, row.client_id)
  const configs = await Promise.all(
    wgs.map(async (w) => toPbWireGuard(w, await computePeers(c.env.DB, { userId: w.user_id ?? 0, tenantId: w.tenant_id ?? 0 }, w))),
  )
  return ok(c, { status: status(RespCode.SUCCESS, 'success'), wireguardConfigs: configs })
})

/** Agent reports WireGuard runtime info — ephemeral topology state; accepted (no-op store). */
agentRoutes.post('/report_wireguard_runtime_info', async (c) => {
  const body = await readBody<{ base?: { clientId?: string; clientSecret?: string } }>(c)
  const row = await authClient(c, body.base)
  if (!row) return err(c, 'invalid client credentials', { status: status(RespCode.UNAUTHORIZED, 'unauthorized') })
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})
