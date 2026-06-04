import type { Context } from 'hono'
import { newRouter, readBody, type AppEnv } from '../http/app'
import { ok, err, RespCode, status } from '../http/envelope'
import {
  listProxyConfigs,
  countProxyConfigs,
  getProxyConfig,
  getProxyConfigRow,
  upsertProxyConfig,
  deleteProxyConfigByName,
  proxyStatsByClient,
  proxyStatsByServer,
  type ProxyConfigRow,
  type ProxyStatsRow,
} from '../db/proxy'
import type { UserScope } from '../db/client'
import type { Env } from '../env'
import {
  b64ToText,
  blobToText,
  parseClientConfig,
  upsertProxy,
  removeProxy,
  type FrpClientConfig,
} from '../frp/config'
import { updateFrpc, resolveTargetClient } from '../services/update-frpc'

/**
 * Proxy config + stats (biz/master/proxy/*). Writes merge the proxy into the per-server
 * CHILD client's config (shadow-aware via resolveTargetClient) and funnel through the
 * shared updateFrpc (persist + EVENT_UPDATE_FRPC). Reads match origin_client_id so
 * shadow parents/children resolve to the same proxies.
 */
export const proxyRoutes = newRouter()

function blobToString(b: ArrayBuffer | null): string {
  return b ? new TextDecoder().decode(new Uint8Array(b)) : ''
}
function toPbProxyConfig(r: ProxyConfigRow) {
  return {
    id: r.id,
    name: r.name ?? '',
    type: r.type ?? '',
    clientId: r.client_id ?? '',
    serverId: r.server_id ?? '',
    config: blobToString(r.content),
    originClientId: r.origin_client_id ?? '',
    stopped: !!r.stopped,
  }
}
function toPbProxyInfo(r: ProxyStatsRow) {
  return {
    name: r.name ?? '',
    type: r.type ?? '',
    clientId: r.client_id ?? '',
    serverId: r.server_id ?? '',
    todayTrafficIn: r.today_traffic_in ?? 0,
    todayTrafficOut: r.today_traffic_out ?? 0,
    historyTrafficIn: r.history_traffic_in ?? 0,
    historyTrafficOut: r.history_traffic_out ?? 0,
    firstSync: false,
  }
}

// ── reads (Phase 1) ──
proxyRoutes.post('/list_configs', async (c) => {
  const b = await readBody<{ page: number; pageSize: number; keyword: string; clientId: string; serverId: string }>(c)
  const scope = c.get('scope')
  const rows = await listProxyConfigs(c.env.DB, scope, b)
  const total = await countProxyConfigs(c.env.DB, scope, b.clientId, b.serverId)
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), total: total?.n ?? rows.length, proxyConfigs: rows.map(toPbProxyConfig) })
})

proxyRoutes.post('/get_config', async (c) => {
  const b = await readBody<{ clientId: string; serverId: string; name: string }>(c)
  const row = await getProxyConfig(c.env.DB, c.get('scope'), b.clientId ?? '', b.serverId ?? '', b.name ?? '')
  if (!row) return ok(c, { status: status(RespCode.NOT_FOUND, 'proxy config not found') })
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), proxyConfig: toPbProxyConfig(row) })
})

proxyRoutes.post('/get_by_cid', async (c) => {
  const { clientId } = await readBody<{ clientId: string }>(c)
  const rows = clientId ? await proxyStatsByClient(c.env.DB, c.get('scope'), clientId) : []
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), proxyInfos: rows.map(toPbProxyInfo) })
})

proxyRoutes.post('/get_by_sid', async (c) => {
  const { serverId } = await readBody<{ serverId: string }>(c)
  const rows = serverId ? await proxyStatsByServer(c.env.DB, c.get('scope'), serverId) : []
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), proxyInfos: rows.map(toPbProxyInfo) })
})

// ── writes / control (Phase 2) ──

/**
 * Resolve the per-server CHILD client (shadow-aware) and load ITS frp config, so
 * proxy merges operate on the right per-server config (not the empty shadow parent).
 */
async function loadClientCfg(env: Env, scope: UserScope, clientId: string, serverId: string) {
  const client = await resolveTargetClient(env, scope, clientId, serverId)
  if (!client) return null
  return { client, cliCfg: parseClientConfig(blobToText(client.config_content)) as FrpClientConfig }
}

interface ProxyObj extends Record<string, unknown> {
  name?: string
  type?: string
}

proxyRoutes.post('/create_config', async (c) => {
  const b = await readBody<{ clientId: string; serverId: string; config: string; overwrite: boolean }>(c)
  if (!b.clientId || !b.serverId || !b.config) return err(c, 'request invalid')
  let proxy: ProxyObj
  try {
    proxy = JSON.parse(b64ToText(b.config)) as ProxyObj
  } catch {
    return err(c, 'invalid proxy config')
  }
  if (!proxy.name) return err(c, 'proxy name required')
  const scope = c.get('scope')
  const loaded = await loadClientCfg(c.env, scope, b.clientId, b.serverId)
  if (!loaded) return err(c, 'cannot get client')
  const exists = (loaded.cliCfg.proxies ?? []).some((p) => p.name === proxy.name)
  if (exists && !b.overwrite) return err(c, 'proxy config already exist')

  upsertProxy(loaded.cliCfg, proxy)
  const res = await updateFrpc(c.env, scope, { clientId: loaded.client.client_id, serverId: b.serverId, cliCfg: loaded.cliCfg })
  if (!res.ok) return err(c, res.msg ?? 'update frpc failed')
  await upsertProxyConfig(c.env.DB, scope, {
    clientId: loaded.client.client_id,
    serverId: b.serverId,
    name: proxy.name,
    type: proxy.type ?? '',
    content: JSON.stringify(proxy),
    originClientId: loaded.client.origin_client_id ?? '',
    stopped: false,
  })
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})

proxyRoutes.post('/update_config', async (c) => {
  const b = await readBody<{ clientId: string; serverId: string; name: string; config: string }>(c)
  if (!b.clientId || !b.serverId || !b.config) return err(c, 'request invalid')
  let proxy: ProxyObj
  try {
    proxy = JSON.parse(b64ToText(b.config)) as ProxyObj
  } catch {
    return err(c, 'invalid proxy config')
  }
  proxy.name = proxy.name ?? b.name
  if (!proxy.name) return err(c, 'proxy name required')
  const scope = c.get('scope')
  const loaded = await loadClientCfg(c.env, scope, b.clientId, b.serverId)
  if (!loaded) return err(c, 'cannot get client')
  upsertProxy(loaded.cliCfg, proxy)
  const res = await updateFrpc(c.env, scope, { clientId: loaded.client.client_id, serverId: b.serverId, cliCfg: loaded.cliCfg })
  if (!res.ok) return err(c, res.msg ?? 'update frpc failed')
  await upsertProxyConfig(c.env.DB, scope, {
    clientId: loaded.client.client_id,
    serverId: b.serverId,
    name: proxy.name,
    type: proxy.type ?? '',
    content: JSON.stringify(proxy),
    originClientId: loaded.client.origin_client_id ?? '',
    stopped: false,
  })
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})

proxyRoutes.post('/delete_config', async (c) => {
  const b = await readBody<{ clientId: string; serverId: string; name: string }>(c)
  if (!b.clientId || !b.serverId || !b.name) return err(c, 'request invalid')
  const scope = c.get('scope')
  const loaded = await loadClientCfg(c.env, scope, b.clientId, b.serverId)
  if (!loaded) return err(c, 'cannot get client')
  removeProxy(loaded.cliCfg, b.name)
  const res = await updateFrpc(c.env, scope, { clientId: loaded.client.client_id, serverId: b.serverId, cliCfg: loaded.cliCfg })
  if (!res.ok) return err(c, res.msg ?? 'update frpc failed')
  await deleteProxyConfigByName(c.env.DB, scope, loaded.client.client_id, b.name)
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})

/** start = add the stored proxy back into the active config; stop = remove it. */
async function toggleProxy(c: Context<AppEnv>, start: boolean) {
  const b = await readBody<{ clientId: string; serverId: string; name: string }>(c)
  if (!b.clientId || !b.serverId || !b.name) return err(c, 'request invalid')
  const scope = c.get('scope')
  const row = await getProxyConfigRow(c.env.DB, scope, b.clientId, b.serverId, b.name)
  if (!row) return ok(c, { status: status(RespCode.NOT_FOUND, 'proxy config not found') })
  const loaded = await loadClientCfg(c.env, scope, b.clientId, b.serverId)
  if (!loaded) return err(c, 'cannot get client')

  let proxy: ProxyObj = { name: b.name, type: row.type ?? '' }
  try {
    proxy = JSON.parse(blobToText(row.content)) as ProxyObj
  } catch {
    /* fall back to the minimal object */
  }
  if (start) upsertProxy(loaded.cliCfg, proxy)
  else removeProxy(loaded.cliCfg, b.name)

  const res = await updateFrpc(c.env, scope, { clientId: loaded.client.client_id, serverId: b.serverId, cliCfg: loaded.cliCfg })
  if (!res.ok) return err(c, res.msg ?? 'update frpc failed')
  await upsertProxyConfig(c.env.DB, scope, {
    clientId: loaded.client.client_id,
    serverId: b.serverId,
    name: b.name,
    type: proxy.type ?? '',
    content: JSON.stringify(proxy),
    originClientId: loaded.client.origin_client_id ?? '',
    stopped: !start,
  })
  return ok(c, { status: status(RespCode.SUCCESS, `${start ? 'start' : 'stop'} proxy success`) })
}

proxyRoutes.post('/start_proxy', (c) => toggleProxy(c, true))
proxyRoutes.post('/stop_proxy', (c) => toggleProxy(c, false))
