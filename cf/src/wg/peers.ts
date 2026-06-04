import type { UserScope } from '../db/client'
import {
  listWireGuards,
  listWireGuardLinks,
  endpointsForWireGuard,
  type WireGuardRow,
  type EndpointRow,
} from '../db/wireguard'

/**
 * WireGuard mesh peer/allowedIPs planner. Ports the static core of
 * services/wg/routing_planner.go (Dijkstra-SPF): build an undirected graph from the
 * active admin links (symmetric, weight = latency), run Dijkstra from each node, and
 * aggregate each destination's CIDR onto the next-hop peer's allowedIPs — giving
 * correct multi-hop transit routing.
 *
 * NOT ported (needs live agent state the stateless Worker lacks): the runtime policy
 * (online pruning, WG handshake-age link viability) and ACL-inferred non-explicit
 * links. Here the graph is exactly the active explicit links.
 */

const ipOnly = (addr: string): string => (addr || '').split('/')[0]
const ipHost = (addr: string): string => {
  const ip = ipOnly(addr)
  if (!ip) return ''
  return ip.includes(':') ? `${ip}/128` : `${ip}/32`
}

interface PlanNode {
  wg: WireGuardRow
  endpoint?: EndpointRow
}

/** Per-node peer configs for a whole network, keyed by wireguard id. */
export async function planNetworkPeers(db: D1Database, scope: UserScope, networkId: number): Promise<Map<number, unknown[]>> {
  const wgs = await listWireGuards(db, scope, '', networkId)
  const links = await listWireGuardLinks(db, scope, networkId)
  const result = new Map<number, unknown[]>()
  if (wgs.length === 0) return result

  const order = wgs.map((w) => w.id).sort((a, b) => a - b)
  const nodes = new Map<number, PlanNode>()
  for (const w of wgs) {
    const eps = await endpointsForWireGuard(db, w.id)
    nodes.set(w.id, { wg: w, endpoint: eps[0] })
  }
  const cidr = (id: number): string => ipHost(nodes.get(id)?.wg.local_address ?? '')

  // Undirected graph from SYMMETRIC active links (both directions present). weight = max latency.
  const dir = new Map<string, number>() // "from->to" -> latency weight
  for (const l of links) {
    if (l.active === 0) continue
    if (!l.from_wire_guard_id || !l.to_wire_guard_id) continue
    dir.set(`${l.from_wire_guard_id}->${l.to_wire_guard_id}`, l.latency_ms && l.latency_ms > 0 ? l.latency_ms : 1)
  }
  const undir = new Map<number, Array<{ to: number; w: number }>>()
  for (const id of order) undir.set(id, [])
  const seen = new Set<string>()
  for (const l of links) {
    if (l.active === 0) continue
    const u = l.from_wire_guard_id ?? 0
    const v = l.to_wire_guard_id ?? 0
    if (!u || !v || u === v) continue
    const [a, b] = u < v ? [u, v] : [v, u]
    const pair = `${a}-${b}`
    if (seen.has(pair)) continue
    const wuv = dir.get(`${u}->${v}`)
    const wvu = dir.get(`${v}->${u}`)
    if (wuv === undefined || wvu === undefined) continue // require both directions
    const w = Math.max(wuv, wvu)
    undir.get(a)!.push({ to: b, w })
    undir.get(b)!.push({ to: a, w })
    seen.add(pair)
  }
  for (const id of order) undir.get(id)!.sort((x, y) => x.to - y.to)

  // Per-source Dijkstra → next-hop allowedIPs aggregation.
  for (const src of order) {
    const dist = new Map<number, number>()
    const prev = new Map<number, number>()
    const visited = new Set<number>()
    for (const id of order) dist.set(id, Infinity)
    dist.set(src, 0)
    for (;;) {
      let u = -1
      let best = Infinity
      for (const id of order) {
        if (!visited.has(id) && dist.get(id)! < best) {
          best = dist.get(id)!
          u = id
        }
      }
      if (u === -1) break
      visited.add(u)
      for (const nb of undir.get(u)!) {
        if (visited.has(nb.to)) continue
        const alt = dist.get(u)! + nb.w
        if (alt < dist.get(nb.to)!) {
          dist.set(nb.to, alt)
          prev.set(nb.to, u)
        } else if (alt === dist.get(nb.to)! && (!prev.has(nb.to) || u < prev.get(nb.to)!)) {
          prev.set(nb.to, u) // deterministic tie-break
        }
      }
    }

    // allowedIps for src: each direct neighbor + every dst routed through it.
    const allowed = new Map<number, Set<string>>()
    for (const nb of undir.get(src)!) allowed.set(nb.to, new Set([cidr(nb.to)].filter(Boolean)))
    for (const dst of order) {
      if (dst === src || !prev.has(dst)) continue
      const next = findNextHop(src, dst, prev)
      if (!next) continue
      const c = cidr(dst)
      if (!c) continue
      if (!allowed.has(next)) allowed.set(next, new Set())
      allowed.get(next)!.add(c)
    }

    const peers: unknown[] = []
    for (const [peerId, ips] of [...allowed.entries()].sort((a, b) => a[0] - b[0])) {
      const pn = nodes.get(peerId)
      if (!pn) continue
      const ep = pn.endpoint
      peers.push({
        id: pn.wg.id,
        clientId: pn.wg.client_id ?? '',
        userId: pn.wg.user_id ?? 0,
        tenantId: pn.wg.tenant_id ?? 0,
        publicKey: pn.wg.public_key ?? '',
        allowedIps: [...ips].sort(),
        endpoint: ep ? { host: ep.host ?? '', port: ep.port ?? 0, clientId: ep.client_id ?? '', type: ep.type ?? '' } : undefined,
        virtualIp: ipOnly(pn.wg.local_address ?? ''),
        listenPort: pn.wg.listen_port ?? 0,
        wsListenPort: pn.wg.ws_listen_port ?? 0,
        useGvisorNet: !!pn.wg.use_gvisor_net,
        persistentKeepalive: 25,
      })
    }
    result.set(src, peers)
  }
  return result
}

/** The first hop from src toward dst on the Dijkstra predecessor tree. */
function findNextHop(src: number, dst: number, prev: Map<number, number>): number {
  let cur = dst
  let guard = 0
  while (prev.get(cur) !== src) {
    const p = prev.get(cur)
    if (p === undefined) return 0
    cur = p
    if (++guard > 10_000) return 0
  }
  return cur
}

/** Peers for a single wireguard (computes the whole network plan, then selects). */
export async function computePeers(db: D1Database, scope: UserScope, wg: WireGuardRow): Promise<unknown[]> {
  if (!wg.network_id) return []
  const plan = await planNetworkPeers(db, scope, wg.network_id)
  return plan.get(wg.id) ?? []
}
