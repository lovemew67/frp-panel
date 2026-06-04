import { newRouter, readBody } from '../http/app'
import { ok, err, RespCode, status } from '../http/envelope'
import {
  listNetworks,
  countNetworks,
  getNetwork,
  listEndpoints,
  getEndpoint,
  endpointsForWireGuard,
  listWireGuardLinks,
  getWireGuardLink,
  listWireGuards,
  getWireGuard,
  createNetwork,
  updateNetwork,
  deleteNetwork,
  createEndpoint,
  updateEndpointRow,
  deleteEndpointRow,
  createLink,
  updateLinkRow,
  deleteLinkRow,
  insertWireGuard,
  updateWireGuardRow,
  deleteWireGuardRow,
  localAddressesByNetwork,
  type NetworkRow,
  type EndpointRow,
  type WireGuardLinkRow,
  type WireGuardRow,
} from '../db/wireguard'
import { getClientByClientId } from '../db/clients'
import { generateWgKeys, allocateIP, cidrBits } from '../wg/helpers'
import { computePeers, planNetworkPeers } from '../wg/peers'
import { agentStub } from '../do/stub'
import { Event } from '../events'
import { encodeReq, decodeResp } from '../wire'

/**
 * WireGuard mesh (biz/master/wg/*). Reads (Phase 1) + writes/control (Phase 2).
 * wireguard create allocates an IP from the network CIDR + generates X25519 keys,
 * then emits EVENT_CREATE_WIREGUARD; delete/restart/update emit the matching events;
 * runtime/get probes the agent live. network/topology (computed) is Phase 2.1.
 */
export const wgRoutes = newRouter()

const parseArr = (s: string | null): string[] => {
  if (!s) return []
  try {
    const v = JSON.parse(s)
    return Array.isArray(v) ? (v as string[]) : []
  } catch {
    return []
  }
}
const parseObj = (s: string | null): unknown => {
  if (!s) return undefined
  try {
    return JSON.parse(s)
  } catch {
    return undefined
  }
}

interface PbEndpoint {
  id?: number
  host?: string
  port?: number
  clientId?: string
  wireguardId?: number
  uri?: string
  type?: string
}
interface PbWgConfig {
  id?: number
  clientId?: string
  interfaceName?: string
  privateKey?: string
  localAddress?: string
  listenPort?: number
  interfaceMtu?: number
  dnsServers?: string[]
  networkId?: number
  tags?: string[]
  wsListenPort?: number
  useGvisorNet?: boolean
  advertisedEndpoints?: PbEndpoint[]
}

function toPbNetwork(r: NetworkRow) {
  return { id: r.id, userId: r.user_id ?? 0, tenantId: r.tenant_id ?? 0, name: r.name ?? '', cidr: r.cidr ?? '', acl: parseObj(r.acl) }
}
function toPbEndpoint(r: EndpointRow) {
  return { id: r.id, host: r.host ?? '', port: r.port ?? 0, clientId: r.client_id ?? '', wireguardId: r.wire_guard_id ?? 0, uri: r.uri ?? '', type: r.type ?? '' }
}
function toPbLink(r: WireGuardLinkRow) {
  return {
    id: r.id,
    fromWireguardId: r.from_wire_guard_id ?? 0,
    toWireguardId: r.to_wire_guard_id ?? 0,
    upBandwidthMbps: r.up_bandwidth_mbps ?? 0,
    downBandwidthMbps: r.down_bandwidth_mbps ?? 0,
    latencyMs: r.latency_ms ?? 0,
    active: !!r.active,
    routes: [],
  }
}
function toPbWireGuard(r: WireGuardRow, advertisedEndpoints: EndpointRow[] = []) {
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
    peers: [],
    advertisedEndpoints: advertisedEndpoints.map(toPbEndpoint),
    dnsServers: parseArr(r.dns_servers),
    networkId: r.network_id ?? 0,
    tags: parseArr(r.tags),
    wsListenPort: r.ws_listen_port ?? 0,
    useGvisorNet: !!r.use_gvisor_net,
    adjs: {},
  }
}

// ─────────────────────────── reads (Phase 1) ───────────────────────────
wgRoutes.post('/network/list', async (c) => {
  const b = await readBody<{ page: number; pageSize: number; keyword: string }>(c)
  const s = c.get('scope')
  const rows = await listNetworks(c.env.DB, s, b.page, b.pageSize, b.keyword ?? '')
  const total = await countNetworks(c.env.DB, s)
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), total: total?.n ?? rows.length, networks: rows.map(toPbNetwork) })
})
wgRoutes.post('/network/get', async (c) => {
  const { id } = await readBody<{ id: number }>(c)
  const row = id ? await getNetwork(c.env.DB, c.get('scope'), id) : null
  if (!row) return ok(c, { status: status(RespCode.NOT_FOUND, 'network not found') })
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), network: toPbNetwork(row) })
})
wgRoutes.post('/endpoint/list', async (c) => {
  const b = await readBody<{ clientId: string; wireguardId: number }>(c)
  const rows = await listEndpoints(c.env.DB, c.get('scope'), b.clientId, b.wireguardId)
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), total: rows.length, endpoints: rows.map(toPbEndpoint) })
})
wgRoutes.post('/endpoint/get', async (c) => {
  const { id } = await readBody<{ id: number }>(c)
  const row = id ? await getEndpoint(c.env.DB, c.get('scope'), id) : null
  if (!row) return ok(c, { status: status(RespCode.NOT_FOUND, 'endpoint not found') })
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), endpoint: toPbEndpoint(row) })
})
wgRoutes.post('/link/list', async (c) => {
  const b = await readBody<{ networkId: number }>(c)
  const rows = await listWireGuardLinks(c.env.DB, c.get('scope'), b.networkId)
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), total: rows.length, wireguardLinks: rows.map(toPbLink) })
})
wgRoutes.post('/link/get', async (c) => {
  const { id } = await readBody<{ id: number }>(c)
  const row = id ? await getWireGuardLink(c.env.DB, c.get('scope'), id) : null
  if (!row) return ok(c, { status: status(RespCode.NOT_FOUND, 'link not found') })
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), wireguardLink: toPbLink(row) })
})
wgRoutes.post('/list', async (c) => {
  const b = await readBody<{ clientId: string; networkId: number }>(c)
  const rows = await listWireGuards(c.env.DB, c.get('scope'), b.clientId, b.networkId)
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), total: rows.length, wireguardConfigs: rows.map((r) => toPbWireGuard(r)) })
})
wgRoutes.post('/get', async (c) => {
  const { id } = await readBody<{ id: number }>(c)
  const row = id ? await getWireGuard(c.env.DB, c.get('scope'), id) : null
  if (!row) return ok(c, { status: status(RespCode.NOT_FOUND, 'wireguard not found') })
  const eps = await endpointsForWireGuard(c.env.DB, row.id)
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), wireguardConfig: toPbWireGuard(row, eps) })
})

// ─────────────────────────── network writes ───────────────────────────
wgRoutes.post('/network/create', async (c) => {
  const b = await readBody<{ network: { name?: string; cidr?: string; acl?: unknown } }>(c)
  const n = b.network
  if (!n?.name || !n.cidr) return err(c, 'invalid request')
  const s = c.get('scope')
  const id = await createNetwork(c.env.DB, s, { name: n.name, cidr: n.cidr, acl: n.acl })
  return ok(c, { status: status(RespCode.SUCCESS, 'success'), network: { id, userId: s.userId, tenantId: s.tenantId, name: n.name, cidr: n.cidr } })
})
wgRoutes.post('/network/update', async (c) => {
  const b = await readBody<{ network: { id?: number; name?: string; cidr?: string; acl?: unknown } }>(c)
  if (!b.network?.id) return err(c, 'invalid id')
  await updateNetwork(c.env.DB, c.get('scope'), b.network.id, b.network)
  return ok(c, { status: status(RespCode.SUCCESS, 'success') })
})
wgRoutes.post('/network/delete', async (c) => {
  const { id } = await readBody<{ id: number }>(c)
  if (!id) return err(c, 'invalid id')
  await deleteNetwork(c.env.DB, c.get('scope'), id)
  return ok(c, { status: status(RespCode.SUCCESS, 'success') })
})
/**
 * Network topology. spf=false → the raw link adjacency (BuildGraph). spf=true → the
 * Dijkstra-SPF planned edges with the computed allowedIPs (the routes actually used),
 * via the static planner in wg/peers.ts. (Runtime-policy pruning is not portable —
 * see wg/peers.ts.)
 */
wgRoutes.post('/network/topology', async (c) => {
  const b = await readBody<{ id: number; spf: boolean }>(c)
  if (!b.id) return err(c, 'invalid id')
  const scope = c.get('scope')
  const wgs = await listWireGuards(c.env.DB, scope, '', b.id)
  if (wgs.length === 0) return err(c, 'no wireguard peers found')
  const adjs: Record<string, { links: unknown[] }> = {}
  for (const w of wgs) adjs[String(w.id)] = { links: [] }

  if (b.spf) {
    const plan = await planNetworkPeers(c.env.DB, scope, b.id)
    for (const [ownerId, peers] of plan) {
      adjs[String(ownerId)] = {
        links: (peers as Array<{ id: number; allowedIps: string[]; endpoint?: unknown }>).map((p) => ({
          toWireguardId: p.id,
          active: true,
          routes: p.allowedIps,
          toEndpoint: p.endpoint,
        })),
      }
    }
  } else {
    const links = await listWireGuardLinks(c.env.DB, scope, b.id)
    for (const l of links) {
      const k = String(l.from_wire_guard_id ?? 0)
      if (!adjs[k]) adjs[k] = { links: [] }
      adjs[k].links.push(toPbLink(l))
    }
  }
  return ok(c, { status: status(RespCode.SUCCESS, 'success'), adjs })
})

// ─────────────────────────── endpoint writes ───────────────────────────
wgRoutes.post('/endpoint/create', async (c) => {
  const b = await readBody<{ endpoint: PbEndpoint }>(c)
  const e = b.endpoint
  if (!e?.clientId || !e.host) return err(c, 'invalid endpoint')
  // ownership: the endpoint's client must belong to the caller.
  if (!(await getClientByClientId(c.env.DB, c.get('scope'), e.clientId))) return err(c, 'cannot get client')
  const id = await createEndpoint(c.env.DB, {
    host: e.host,
    port: e.port ?? 0,
    uri: e.uri ?? '',
    type: e.type ?? '',
    wireGuardId: e.wireguardId ?? 0,
    clientId: e.clientId,
  })
  return ok(c, { status: status(RespCode.SUCCESS, 'success'), endpoint: { ...toPbEndpointInput(e), id } })
})
wgRoutes.post('/endpoint/update', async (c) => {
  const b = await readBody<{ endpoint: PbEndpoint }>(c)
  if (!b.endpoint?.id) return err(c, 'invalid id')
  if (!(await getEndpoint(c.env.DB, c.get('scope'), b.endpoint.id))) return err(c, 'endpoint not found')
  await updateEndpointRow(c.env.DB, b.endpoint.id, {
    host: b.endpoint.host,
    port: b.endpoint.port,
    uri: b.endpoint.uri,
    type: b.endpoint.type,
    wireGuardId: b.endpoint.wireguardId,
  })
  return ok(c, { status: status(RespCode.SUCCESS, 'success') })
})
wgRoutes.post('/endpoint/delete', async (c) => {
  const { id } = await readBody<{ id: number }>(c)
  if (!id) return err(c, 'invalid id')
  if (!(await getEndpoint(c.env.DB, c.get('scope'), id))) return err(c, 'endpoint not found')
  await deleteEndpointRow(c.env.DB, id)
  return ok(c, { status: status(RespCode.SUCCESS, 'success') })
})

function toPbEndpointInput(e: PbEndpoint) {
  return { host: e.host ?? '', port: e.port ?? 0, clientId: e.clientId ?? '', wireguardId: e.wireguardId ?? 0, uri: e.uri ?? '', type: e.type ?? '' }
}

// ─────────────────────────── link writes ───────────────────────────
wgRoutes.post('/link/create', async (c) => {
  const b = await readBody<{ wireguardLink: Record<string, unknown> }>(c)
  const l = (b.wireguardLink ?? {}) as {
    networkId?: number
    fromWireguardId?: number
    toWireguardId?: number
    toEndpointId?: number
    upBandwidthMbps?: number
    downBandwidthMbps?: number
    latencyMs?: number
    active?: boolean
  }
  if (!l.fromWireguardId || !l.toWireguardId) return err(c, 'invalid link')
  const id = await createLink(c.env.DB, c.get('scope'), {
    networkId: l.networkId ?? 0,
    fromWireguardId: l.fromWireguardId,
    toWireguardId: l.toWireguardId,
    toEndpointId: l.toEndpointId ?? 0,
    upBandwidthMbps: l.upBandwidthMbps ?? 0,
    downBandwidthMbps: l.downBandwidthMbps ?? 0,
    latencyMs: l.latencyMs ?? 0,
    active: l.active ?? true,
  })
  return ok(c, { status: status(RespCode.SUCCESS, 'success'), wireguardLink: { ...l, id } })
})
wgRoutes.post('/link/update', async (c) => {
  const b = await readBody<{ wireguardLink: { id?: number; upBandwidthMbps?: number; downBandwidthMbps?: number; latencyMs?: number; active?: boolean } }>(c)
  if (!b.wireguardLink?.id) return err(c, 'invalid id')
  await updateLinkRow(c.env.DB, c.get('scope'), b.wireguardLink.id, b.wireguardLink)
  return ok(c, { status: status(RespCode.SUCCESS, 'success') })
})
wgRoutes.post('/link/delete', async (c) => {
  const { id } = await readBody<{ id: number }>(c)
  if (!id) return err(c, 'invalid id')
  await deleteLinkRow(c.env.DB, c.get('scope'), id)
  return ok(c, { status: status(RespCode.SUCCESS, 'success') })
})

// ─────────────────────────── wireguard writes / control ───────────────────────────
wgRoutes.post('/create', async (c) => {
  const b = await readBody<{ wireguardConfig: PbWgConfig }>(c)
  const cfg = b.wireguardConfig
  if (!cfg?.clientId || !cfg.interfaceName || !cfg.localAddress || !cfg.networkId) return err(c, 'invalid wireguard config')
  const s = c.get('scope')
  const network = await getNetwork(c.env.DB, s, cfg.networkId)
  if (!network?.cidr) return err(c, 'cannot get network')

  const allocated = await localAddressesByNetwork(c.env.DB, s, cfg.networkId)
  let ip: string
  try {
    ip = allocateIP(network.cidr, allocated, cfg.localAddress)
  } catch (e) {
    return err(c, `allocate ip failed: ${(e as Error).message}`)
  }
  const localAddress = `${ip}/${cidrBits(network.cidr)}`
  const keys = await generateWgKeys()

  const id = await insertWireGuard(c.env.DB, s, {
    name: cfg.interfaceName,
    privateKey: keys.privateKeyBase64,
    publicKey: keys.publicKeyBase64,
    localAddress,
    listenPort: cfg.listenPort ?? 0,
    interfaceMtu: cfg.interfaceMtu ?? 0,
    dnsServers: cfg.dnsServers ?? [],
    clientId: cfg.clientId,
    networkId: cfg.networkId,
    tags: cfg.tags ?? [],
    wsListenPort: cfg.wsListenPort ?? 0,
    useGvisorNet: !!cfg.useGvisorNet,
  })

  // bind/create advertised endpoints
  for (const ep of cfg.advertisedEndpoints ?? []) {
    if (ep.id && ep.id > 0) await updateEndpointRow(c.env.DB, ep.id, { wireGuardId: id })
    else if (ep.host) await createEndpoint(c.env.DB, { host: ep.host, port: ep.port ?? 0, uri: ep.uri ?? '', type: ep.type ?? '', wireGuardId: id, clientId: cfg.clientId })
  }

  // compute the (basic) mesh peers from the network's wireguards + links.
  const wgRow = await getWireGuard(c.env.DB, s, id)
  const peers = wgRow ? await computePeers(c.env.DB, s, wgRow) : []
  const created = { ...cfg, id, privateKey: keys.privateKeyBase64, localAddress, peers }
  await agentStub(c.env, 'client', cfg.clientId).sendAgent(Event.CREATE_WIREGUARD, encodeReq(Event.CREATE_WIREGUARD, { clientId: cfg.clientId, wireguardConfig: created }))
  return ok(c, { status: status(RespCode.SUCCESS, 'success'), wireguardConfig: created })
})

wgRoutes.post('/update', async (c) => {
  const b = await readBody<{ wireguardConfig: PbWgConfig }>(c)
  const cfg = b.wireguardConfig
  if (!cfg?.id || !cfg.clientId || !cfg.interfaceName || !cfg.privateKey || !cfg.localAddress) return err(c, 'invalid wireguard config')
  const s = c.get('scope')
  await updateWireGuardRow(c.env.DB, s, cfg.id, {
    name: cfg.interfaceName,
    privateKey: cfg.privateKey,
    localAddress: cfg.localAddress,
    listenPort: cfg.listenPort,
    interfaceMtu: cfg.interfaceMtu,
    dnsServers: cfg.dnsServers,
    tags: cfg.tags,
    wsListenPort: cfg.wsListenPort,
    useGvisorNet: cfg.useGvisorNet,
  })
  for (const ep of cfg.advertisedEndpoints ?? []) {
    if (ep.id && ep.id > 0) await updateEndpointRow(c.env.DB, ep.id, { wireGuardId: cfg.id })
    else if (ep.host) await createEndpoint(c.env.DB, { host: ep.host, port: ep.port ?? 0, uri: ep.uri ?? '', type: ep.type ?? '', wireGuardId: cfg.id, clientId: cfg.clientId })
  }
  await agentStub(c.env, 'client', cfg.clientId).sendAgent(Event.UPDATE_WIREGUARD, encodeReq(Event.UPDATE_WIREGUARD, { clientId: cfg.clientId, wireguardConfig: cfg }))
  return ok(c, { status: status(RespCode.SUCCESS, 'success') })
})

wgRoutes.post('/delete', async (c) => {
  const { id } = await readBody<{ id: number }>(c)
  if (!id) return ok(c, { status: status(RespCode.INVALID, 'invalid id') })
  const s = c.get('scope')
  const wg = await getWireGuard(c.env.DB, s, id)
  if (!wg) return err(c, 'cannot get wireguard')
  await deleteWireGuardRow(c.env.DB, s, id)
  await agentStub(c.env, 'client', wg.client_id ?? '').sendAgent(Event.DELETE_WIREGUARD, encodeReq(Event.DELETE_WIREGUARD, { clientId: wg.client_id, interfaceName: wg.name }))
  return ok(c, { status: status(RespCode.SUCCESS, 'success') })
})

/** restart = delete + create events (Go falls back to this; direct restart is disabled). */
wgRoutes.post('/restart', async (c) => {
  const { id } = await readBody<{ id: number }>(c)
  if (!id) return err(c, 'invalid id')
  const s = c.get('scope')
  const wg = await getWireGuard(c.env.DB, s, id)
  if (!wg) return err(c, 'cannot get wireguard')
  const eps = await endpointsForWireGuard(c.env.DB, wg.id)
  const peers = await computePeers(c.env.DB, s, wg)
  const stub = agentStub(c.env, 'client', wg.client_id ?? '')
  await stub.sendAgent(Event.DELETE_WIREGUARD, encodeReq(Event.DELETE_WIREGUARD, { clientId: wg.client_id, interfaceName: wg.name }))
  await stub.sendAgent(Event.CREATE_WIREGUARD, encodeReq(Event.CREATE_WIREGUARD, { clientId: wg.client_id, wireguardConfig: { ...toPbWireGuard(wg, eps), peers } }))
  return ok(c, { status: status(RespCode.SUCCESS, 'success') })
})

/** Live runtime info probe (EVENT_GET_WIREGUARD_RUNTIME_INFO). */
wgRoutes.post('/runtime/get', async (c) => {
  const b = await readBody<{ id: number; clientId: string; interfaceName: string }>(c)
  const s = c.get('scope')
  let clientId = b.clientId
  let interfaceName = b.interfaceName
  if (b.id) {
    const wg = await getWireGuard(c.env.DB, s, b.id)
    if (!wg) return err(c, 'cannot get wireguard')
    clientId = wg.client_id ?? ''
    interfaceName = wg.name ?? ''
  }
  if (!clientId) return err(c, 'invalid request')
  try {
    const r = await agentStub(c.env, 'client', clientId).callAgent(Event.GET_WIREGUARD_RUNTIME_INFO, encodeReq(Event.GET_WIREGUARD_RUNTIME_INFO, { clientId, interfaceName }), 5_000)
    return ok(c, { status: status(RespCode.SUCCESS, 'ok'), runtimeInfo: decodeResp(Event.GET_WIREGUARD_RUNTIME_INFO, r.data) ?? undefined })
  } catch (e) {
    return err(c, `get runtime info failed: ${(e as Error).message}`)
  }
})
