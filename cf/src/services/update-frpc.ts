import type { Env } from '../env'
import type { UserScope } from '../db/client'
import {
  getClientByClientId,
  updateClientConfig,
  getChildClient,
  countClientsByOrigin,
  createChildClient,
  makeClientShadow,
  type ClientRow,
} from '../db/clients'
import { getServerByServerId } from '../db/servers'
import { getUserById } from '../db/users'
import {
  injectServer,
  applyFrpsUrl,
  validFrpsScheme,
  parseServerConfig,
  blobToText,
  serialize,
  type FrpClientConfig,
} from '../frp/config'
import { agentStub } from '../do/stub'
import { Event } from '../events'
import { encodeReq } from '../wire'

export interface UpdateFrpcResult {
  ok: boolean
  msg?: string
}

/** The child client for (originId, serverId), creating it (and the shadow split) as needed. */
async function getOrCreateChild(env: Env, scope: UserScope, originId: string, serverId: string, originSecret: string): Promise<ClientRow | null> {
  const existing = await getChildClient(env.DB, scope, originId, serverId)
  if (existing) return existing
  const count = await countClientsByOrigin(env.DB, scope, originId)
  const childId = `${originId}@${count + 1}`
  await createChildClient(env.DB, scope, { childId, serverId, originId, connectSecret: originSecret })
  return getClientByClientId(env.DB, scope, childId)
}

/**
 * Resolve the per-server CHILD client to operate on for (clientId, serverId),
 * performing the shadow split (MakeClientShadowed / ChildClientForServer) as needed.
 * Used by proxy/ingress handlers so they load+merge the CHILD's config, not the
 * shadow parent's (which is empty). Returns null if the requested client is missing.
 */
export async function resolveTargetClient(env: Env, scope: UserScope, clientId: string, serverId: string): Promise<ClientRow | null> {
  const reqClient = await getClientByClientId(env.DB, scope, clientId)
  if (!reqClient) return null
  const hasOrigin = !!(reqClient.origin_client_id && reqClient.origin_client_id.length > 0)
  if (reqClient.is_shadow) {
    return getOrCreateChild(env, scope, reqClient.client_id, serverId, reqClient.connect_secret)
  }
  if (!hasOrigin) {
    await makeClientShadow(env.DB, scope, reqClient.client_id)
    return getOrCreateChild(env, scope, reqClient.client_id, serverId, reqClient.connect_secret)
  }
  return reqClient // already a child
}

/**
 * Shared write+control path (biz/master/client/update_tunnel.go UpdateFrpcHander).
 * Resolves the per-server CHILD client (converting a fresh client into a shadow parent
 * on first multi-server assignment), injects the frps addr/port + user, persists the
 * child config, then pushes EVENT_UPDATE_FRPC (with the child id) to the ORIGIN agent
 * — which holds the control connection and runs one frpc per child.
 *
 * Single-server clients (no origin, one server) stay as plain clients — the shadow
 * split only happens once a client is configured against a server.
 */
export async function updateFrpc(
  env: Env,
  scope: UserScope,
  req: { clientId: string; serverId: string; cliCfg: FrpClientConfig; comment?: string; frpsUrl?: string },
): Promise<UpdateFrpcResult> {
  const target = await resolveTargetClient(env, scope, req.clientId, req.serverId)
  if (!target) return { ok: false, msg: 'cannot get client' }

  const server = await getServerByServerId(env.DB, scope, req.serverId)
  if (!server || !server.config_content || !server.server_ip) {
    return { ok: false, msg: 'server is not prepared, pls update server config first' }
  }

  const cliCfg = req.cliCfg
  const srvCfg = parseServerConfig(blobToText(server.config_content))
  const user = (await getUserById(env.DB, scope.userId))?.user_name ?? ''
  injectServer(cliCfg, srvCfg, server.server_ip, user)

  // frps url override (request wins over the stored one), like UpdateFrpcHander.
  const frpsUrl = req.frpsUrl || target.frps_url || ''
  if (frpsUrl) {
    try {
      const u = new URL(frpsUrl)
      if (!validFrpsScheme(u.protocol.replace(':', ''))) return { ok: false, msg: 'invalid frps scheme' }
      applyFrpsUrl(cliCfg, frpsUrl)
    } catch {
      return { ok: false, msg: 'invalid frps url' }
    }
  }

  const serialized = serialize(cliCfg)
  await updateClientConfig(env.DB, scope, target.client_id, {
    configContent: serialized,
    serverId: req.serverId,
    comment: req.comment,
    frpsUrl: frpsUrl || undefined,
  })

  // Push EVENT_UPDATE_FRPC (with the child id) to the ORIGIN, which holds the connection.
  const originId = target.origin_client_id && target.origin_client_id.length > 0 ? target.origin_client_id : target.client_id
  const origin = await getClientByClientId(env.DB, scope, originId)
  if (origin && !origin.stopped) {
    try {
      await agentStub(env, 'client', originId).sendAgent(
        Event.UPDATE_FRPC,
        encodeReq(Event.UPDATE_FRPC, { clientId: target.client_id, serverId: req.serverId, config: serialized }),
      )
    } catch {
      /* agent offline — config is persisted; it'll pull on reconnect */
    }
  }
  return { ok: true }
}
