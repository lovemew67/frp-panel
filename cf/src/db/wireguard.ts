import { all, first, run, nowRFC3339, type UserScope } from './client'

/** networks table (models/wireguard.go NetworkEntity). acl is JSON pb.AclConfig. */
export interface NetworkRow {
  id: number
  name: string | null
  user_id: number | null
  tenant_id: number | null
  cidr: string | null
  acl: string | null
}

/** endpoints table (models/wireguard.go EndpointEntity). No user_id/tenant_id — scope via client. */
export interface EndpointRow {
  id: number
  host: string | null
  port: number | null
  uri: string | null
  type: string | null
  wire_guard_id: number | null
  client_id: string | null
}

/** wireguard_links table (models/wg_link.go). from/to_wire_guard_id are GORM column names. */
export interface WireGuardLinkRow {
  id: number
  user_id: number | null
  tenant_id: number | null
  network_id: number | null
  from_wire_guard_id: number | null
  to_wire_guard_id: number | null
  to_endpoint_id: number | null
  up_bandwidth_mbps: number | null
  down_bandwidth_mbps: number | null
  latency_ms: number | null
  active: number | null
}

/** wireguards table (models/wireguard.go). name == interface name. dns_servers/tags are JSON arrays. */
export interface WireGuardRow {
  id: number
  name: string | null
  user_id: number | null
  tenant_id: number | null
  private_key: string | null
  public_key: string | null
  local_address: string | null
  listen_port: number | null
  interface_mtu: number | null
  dns_servers: string | null
  client_id: string | null
  network_id: number | null
  tags: string | null
  ws_listen_port: number | null
  use_gvisor_net: number | null
}

// ── networks ──
export function listNetworks(db: D1Database, s: UserScope, page = 1, pageSize = 10, keyword = '') {
  const kw = `%${keyword}%`
  return all<NetworkRow>(
    db,
    `SELECT * FROM networks WHERE user_id = ? AND tenant_id = ? AND deleted_at IS NULL
       AND (? = '%%' OR name LIKE ?) ORDER BY id DESC LIMIT ? OFFSET ?`,
    s.userId,
    s.tenantId,
    kw,
    kw,
    pageSize,
    (Math.max(1, page) - 1) * pageSize,
  )
}
export function countNetworks(db: D1Database, s: UserScope) {
  return first<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM networks WHERE user_id = ? AND tenant_id = ? AND deleted_at IS NULL', s.userId, s.tenantId)
}
export function getNetwork(db: D1Database, s: UserScope, id: number) {
  return first<NetworkRow>(db, 'SELECT * FROM networks WHERE id = ? AND user_id = ? AND tenant_id = ? AND deleted_at IS NULL', id, s.userId, s.tenantId)
}

// ── endpoints (scoped via owning client) ──
export function listEndpoints(db: D1Database, s: UserScope, clientId?: string, wireguardId?: number) {
  return all<EndpointRow>(
    db,
    `SELECT e.* FROM endpoints e
       JOIN clients c ON c.client_id = e.client_id AND c.user_id = ? AND c.tenant_id = ?
      WHERE e.deleted_at IS NULL
        AND (? = '' OR e.client_id = ?)
        AND (? = 0 OR e.wire_guard_id = ?)
      ORDER BY e.id DESC`,
    s.userId,
    s.tenantId,
    clientId ?? '',
    clientId ?? '',
    wireguardId ?? 0,
    wireguardId ?? 0,
  )
}
export function getEndpoint(db: D1Database, s: UserScope, id: number) {
  return first<EndpointRow>(
    db,
    `SELECT e.* FROM endpoints e
       JOIN clients c ON c.client_id = e.client_id AND c.user_id = ? AND c.tenant_id = ?
      WHERE e.id = ? AND e.deleted_at IS NULL`,
    s.userId,
    s.tenantId,
    id,
  )
}
export function endpointsForWireGuard(db: D1Database, wireguardId: number) {
  return all<EndpointRow>(db, 'SELECT * FROM endpoints WHERE wire_guard_id = ? AND deleted_at IS NULL', wireguardId)
}
export function endpointById(db: D1Database, id: number) {
  return first<EndpointRow>(db, 'SELECT * FROM endpoints WHERE id = ? AND deleted_at IS NULL', id)
}

// ── links ──
export function listWireGuardLinks(db: D1Database, s: UserScope, networkId?: number) {
  return all<WireGuardLinkRow>(
    db,
    `SELECT * FROM wireguard_links WHERE user_id = ? AND tenant_id = ? AND deleted_at IS NULL
       AND (? = 0 OR network_id = ?) ORDER BY id DESC`,
    s.userId,
    s.tenantId,
    networkId ?? 0,
    networkId ?? 0,
  )
}
export function getWireGuardLink(db: D1Database, s: UserScope, id: number) {
  return first<WireGuardLinkRow>(db, 'SELECT * FROM wireguard_links WHERE id = ? AND user_id = ? AND tenant_id = ? AND deleted_at IS NULL', id, s.userId, s.tenantId)
}

// ── wireguards ──
export function listWireGuards(db: D1Database, s: UserScope, clientId?: string, networkId?: number) {
  return all<WireGuardRow>(
    db,
    `SELECT * FROM wireguards WHERE user_id = ? AND tenant_id = ? AND deleted_at IS NULL
       AND (? = '' OR client_id = ?)
       AND (? = 0 OR network_id = ?) ORDER BY id DESC`,
    s.userId,
    s.tenantId,
    clientId ?? '',
    clientId ?? '',
    networkId ?? 0,
    networkId ?? 0,
  )
}
export function getWireGuard(db: D1Database, s: UserScope, id: number) {
  return first<WireGuardRow>(db, 'SELECT * FROM wireguards WHERE id = ? AND user_id = ? AND tenant_id = ? AND deleted_at IS NULL', id, s.userId, s.tenantId)
}

// ── writes (Phase 2) ──
function ts() {
  return nowRFC3339()
}

// networks
export async function createNetwork(db: D1Database, s: UserScope, n: { name: string; cidr: string; acl?: unknown }): Promise<number> {
  const t = ts()
  const r = await run(
    db,
    'INSERT INTO networks (created_at, updated_at, name, user_id, tenant_id, cidr, acl) VALUES (?, ?, ?, ?, ?, ?, ?)',
    t,
    t,
    n.name,
    s.userId,
    s.tenantId,
    n.cidr,
    n.acl ? JSON.stringify(n.acl) : null,
  )
  return Number(r.meta.last_row_id)
}
export async function updateNetwork(db: D1Database, s: UserScope, id: number, n: { name?: string; cidr?: string; acl?: unknown }): Promise<void> {
  await run(
    db,
    'UPDATE networks SET name = COALESCE(?, name), cidr = COALESCE(?, cidr), acl = COALESCE(?, acl), updated_at = ? WHERE id = ? AND user_id = ? AND tenant_id = ?',
    n.name || null,
    n.cidr || null,
    n.acl ? JSON.stringify(n.acl) : null,
    ts(),
    id,
    s.userId,
    s.tenantId,
  )
}
export async function deleteNetwork(db: D1Database, s: UserScope, id: number): Promise<void> {
  await run(db, 'DELETE FROM networks WHERE id = ? AND user_id = ? AND tenant_id = ?', id, s.userId, s.tenantId)
}

// endpoints (scope is enforced via the owning client in the route layer)
export async function createEndpoint(db: D1Database, e: { host: string; port: number; uri: string; type: string; wireGuardId: number; clientId: string }): Promise<number> {
  const t = ts()
  const r = await run(
    db,
    'INSERT INTO endpoints (created_at, updated_at, host, port, uri, type, wire_guard_id, client_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    t,
    t,
    e.host,
    e.port,
    e.uri,
    e.type,
    e.wireGuardId,
    e.clientId,
  )
  return Number(r.meta.last_row_id)
}
export async function updateEndpointRow(db: D1Database, id: number, e: { host?: string; port?: number; uri?: string; type?: string; wireGuardId?: number }): Promise<void> {
  await run(
    db,
    'UPDATE endpoints SET host = COALESCE(?, host), port = COALESCE(?, port), uri = COALESCE(?, uri), type = COALESCE(?, type), wire_guard_id = COALESCE(?, wire_guard_id), updated_at = ? WHERE id = ?',
    e.host || null,
    e.port ?? null,
    e.uri || null,
    e.type || null,
    e.wireGuardId ?? null,
    ts(),
    id,
  )
}
export async function deleteEndpointRow(db: D1Database, id: number): Promise<void> {
  await run(db, 'DELETE FROM endpoints WHERE id = ?', id)
}

// links
export async function createLink(db: D1Database, s: UserScope, l: { networkId: number; fromWireguardId: number; toWireguardId: number; toEndpointId: number; upBandwidthMbps: number; downBandwidthMbps: number; latencyMs: number; active: boolean }): Promise<number> {
  const t = ts()
  const r = await run(
    db,
    `INSERT INTO wireguard_links
       (created_at, updated_at, user_id, tenant_id, network_id, from_wire_guard_id, to_wire_guard_id, to_endpoint_id, up_bandwidth_mbps, down_bandwidth_mbps, latency_ms, active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    t,
    t,
    s.userId,
    s.tenantId,
    l.networkId,
    l.fromWireguardId,
    l.toWireguardId,
    l.toEndpointId,
    l.upBandwidthMbps,
    l.downBandwidthMbps,
    l.latencyMs,
    l.active ? 1 : 0,
  )
  return Number(r.meta.last_row_id)
}
export async function updateLinkRow(db: D1Database, s: UserScope, id: number, l: { upBandwidthMbps?: number; downBandwidthMbps?: number; latencyMs?: number; active?: boolean }): Promise<void> {
  await run(
    db,
    `UPDATE wireguard_links SET up_bandwidth_mbps = COALESCE(?, up_bandwidth_mbps),
        down_bandwidth_mbps = COALESCE(?, down_bandwidth_mbps), latency_ms = COALESCE(?, latency_ms),
        active = COALESCE(?, active), updated_at = ? WHERE id = ? AND user_id = ? AND tenant_id = ?`,
    l.upBandwidthMbps ?? null,
    l.downBandwidthMbps ?? null,
    l.latencyMs ?? null,
    l.active === undefined ? null : l.active ? 1 : 0,
    ts(),
    id,
    s.userId,
    s.tenantId,
  )
}
export async function deleteLinkRow(db: D1Database, s: UserScope, id: number): Promise<void> {
  await run(db, 'DELETE FROM wireguard_links WHERE id = ? AND user_id = ? AND tenant_id = ?', id, s.userId, s.tenantId)
}

// wireguards
export async function insertWireGuard(
  db: D1Database,
  s: UserScope,
  w: { name: string; privateKey: string; publicKey: string; localAddress: string; listenPort: number; interfaceMtu: number; dnsServers: string[]; clientId: string; networkId: number; tags: string[]; wsListenPort: number; useGvisorNet: boolean },
): Promise<number> {
  const t = ts()
  const r = await run(
    db,
    `INSERT INTO wireguards
       (created_at, updated_at, name, user_id, tenant_id, private_key, public_key, local_address, listen_port, interface_mtu, dns_servers, client_id, network_id, tags, ws_listen_port, use_gvisor_net)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    t,
    t,
    w.name,
    s.userId,
    s.tenantId,
    w.privateKey,
    w.publicKey,
    w.localAddress,
    w.listenPort,
    w.interfaceMtu,
    JSON.stringify(w.dnsServers ?? []),
    w.clientId,
    w.networkId,
    JSON.stringify(w.tags ?? []),
    w.wsListenPort,
    w.useGvisorNet ? 1 : 0,
  )
  return Number(r.meta.last_row_id)
}
export async function updateWireGuardRow(
  db: D1Database,
  s: UserScope,
  id: number,
  w: { name?: string; privateKey?: string; localAddress?: string; listenPort?: number; interfaceMtu?: number; dnsServers?: string[]; tags?: string[]; wsListenPort?: number; useGvisorNet?: boolean },
): Promise<void> {
  await run(
    db,
    `UPDATE wireguards SET
        name = COALESCE(?, name), private_key = COALESCE(?, private_key), local_address = COALESCE(?, local_address),
        listen_port = COALESCE(?, listen_port), interface_mtu = COALESCE(?, interface_mtu),
        dns_servers = COALESCE(?, dns_servers), tags = COALESCE(?, tags),
        ws_listen_port = COALESCE(?, ws_listen_port), use_gvisor_net = COALESCE(?, use_gvisor_net), updated_at = ?
      WHERE id = ? AND user_id = ? AND tenant_id = ?`,
    w.name || null,
    w.privateKey || null,
    w.localAddress || null,
    w.listenPort ?? null,
    w.interfaceMtu ?? null,
    w.dnsServers ? JSON.stringify(w.dnsServers) : null,
    w.tags ? JSON.stringify(w.tags) : null,
    w.wsListenPort ?? null,
    w.useGvisorNet === undefined ? null : w.useGvisorNet ? 1 : 0,
    ts(),
    id,
    s.userId,
    s.tenantId,
  )
}
export async function deleteWireGuardRow(db: D1Database, s: UserScope, id: number): Promise<void> {
  await run(db, 'DELETE FROM wireguards WHERE id = ? AND user_id = ? AND tenant_id = ?', id, s.userId, s.tenantId)
}

/** WireGuards for a client (AdminListWireGuardsWithClientID — agent-authed, no user scope). */
export function wireguardsByClientId(db: D1Database, clientId: string) {
  return all<WireGuardRow>(db, 'SELECT * FROM wireguards WHERE client_id = ? AND deleted_at IS NULL', clientId)
}

/** Allocated local addresses in a network (for IP allocation). */
export async function localAddressesByNetwork(db: D1Database, s: UserScope, networkId: number): Promise<string[]> {
  const rows = await all<{ local_address: string | null }>(
    db,
    'SELECT local_address FROM wireguards WHERE network_id = ? AND user_id = ? AND tenant_id = ? AND deleted_at IS NULL',
    networkId,
    s.userId,
    s.tenantId,
  )
  return rows.map((r) => r.local_address ?? '').filter(Boolean)
}
