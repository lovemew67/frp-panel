/**
 * Minimal frp v1 config manipulation. The client `config_content` is a frp JSON
 * object with a `proxies` array; proxy writes merge/remove entries by name and the
 * server addr/port is injected from the frps config (biz/master/client/update_tunnel.go,
 * biz/master/proxy/*). Keys are frp's camelCase (verified against www/types/*).
 *
 * We treat each proxy as an opaque JSON object (only its top-level `name`/`type`
 * matter here), so nested plugin/visitor structures are preserved verbatim.
 */
export interface FrpClientConfig {
  serverAddr?: string
  serverPort?: number
  user?: string
  transport?: { protocol?: string; [k: string]: unknown }
  proxies?: Array<Record<string, unknown> & { name?: string; type?: string }>
  visitors?: Array<Record<string, unknown> & { name?: string }>
  [k: string]: unknown
}

export interface FrpServerConfig {
  bindPort?: number
  kcpBindPort?: number
  quicBindPort?: number
  [k: string]: unknown
}

export function b64ToText(b64: string): string {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new TextDecoder().decode(bytes)
}

export function blobToText(b: ArrayBuffer | null): string {
  return b ? new TextDecoder().decode(new Uint8Array(b)) : ''
}

export function parseClientConfig(s: string): FrpClientConfig {
  if (!s) return {}
  try {
    return JSON.parse(s) as FrpClientConfig
  } catch {
    return {}
  }
}

export function parseServerConfig(s: string): FrpServerConfig {
  if (!s) return {}
  try {
    return JSON.parse(s) as FrpServerConfig
  } catch {
    return {}
  }
}

export function serverPortFor(srv: FrpServerConfig, protocol?: string): number {
  if (protocol === 'kcp') return srv.kcpBindPort ?? 0
  if (protocol === 'quic') return srv.quicBindPort ?? 0
  return srv.bindPort ?? 0
}

/** Inject serverAddr/serverPort (by transport protocol) + user, mirroring UpdateFrpcHander. */
export function injectServer(cli: FrpClientConfig, srv: FrpServerConfig, serverIp: string, user: string): void {
  cli.serverAddr = serverIp
  cli.serverPort = serverPortFor(srv, cli.transport?.protocol)
  cli.user = user
}

/** Override serverAddr/port/protocol from a frps URL like tcp://host:7000 (CDN/relay case). */
export function applyFrpsUrl(cli: FrpClientConfig, frpsUrl: string): void {
  const u = new URL(frpsUrl)
  cli.serverAddr = u.hostname
  cli.serverPort = u.port ? parseInt(u.port, 10) : cli.serverPort
  cli.transport = { ...(cli.transport ?? {}), protocol: u.protocol.replace(':', '') }
}

export function validFrpsScheme(scheme: string): boolean {
  return ['tcp', 'kcp', 'quic', 'websocket', 'wss'].includes(scheme)
}

/** Replace-by-name then append a proxy. */
export function upsertProxy(cli: FrpClientConfig, proxy: Record<string, unknown> & { name?: string }): void {
  cli.proxies = (cli.proxies ?? []).filter((p) => p.name !== proxy.name)
  cli.proxies.push(proxy)
}

export function removeProxy(cli: FrpClientConfig, name: string): void {
  cli.proxies = (cli.proxies ?? []).filter((p) => p.name !== name)
}

export function serialize(cfg: unknown): string {
  return JSON.stringify(cfg)
}
