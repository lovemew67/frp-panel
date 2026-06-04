import { newRouter } from '../http/app'
import { ok, RespCode, status } from '../http/envelope'
import { agentStub } from '../do/stub'
import { first } from '../db/client'

export const platformRoutes = newRouter()

/** GET /platform/baseinfo — counts + the URLs the UI shows in install commands. */
platformRoutes.get('/baseinfo', async (c) => {
  const s = c.get('scope')
  const url = new URL(c.req.url)
  const scheme = c.env.MASTER_API_SCHEME || (url.protocol === 'https:' ? 'https' : 'http')
  const wsScheme = scheme === 'https' ? 'wss' : 'ws'

  const totalClients = await count(c.env.DB, 'clients', s.userId, s.tenantId)
  const totalServers = await count(c.env.DB, 'servers', s.userId, s.tenantId)
  const configuredClients = await count(c.env.DB, 'clients', s.userId, s.tenantId, 'LENGTH(config_content) > 0')
  const configuredServers = await count(c.env.DB, 'servers', s.userId, s.tenantId, 'LENGTH(config_content) > 0')

  return ok(c, {
    status: status(RespCode.SUCCESS, 'ok'),
    totalClientCount: totalClients,
    totalServerCount: totalServers,
    configuredClientCount: configuredClients,
    configuredServerCount: configuredServers,
    unconfiguredClientCount: totalClients - configuredClients,
    unconfiguredServerCount: totalServers - configuredServers,
    masterApiScheme: scheme,
    clientApiUrl: `${scheme}://${url.host}`,
    clientRpcUrl: `${wsScheme}://${url.host}/agent/connect`,
    githubProxyUrl: '',
  })
})

/** POST /platform/clientsstatus — live online/ping via the per-agent DO. */
platformRoutes.post('/clientsstatus', async (c) => {
  const body = await c.req
    .json<{ clientType?: string; clientIds?: string[] }>()
    .catch(() => ({}) as { clientType?: string; clientIds?: string[] })
  const kind = body.clientType === 'CLIENT_TYPE_FRPS' ? 'server' : 'client'
  const ids = body.clientIds ?? []
  const clients: Record<string, unknown> = {}
  await Promise.all(
    ids.map(async (id) => {
      try {
        const probe = await agentStub(c.env, kind, id).ping(3_000)
        clients[id] = {
          clientType: body.clientType ?? 'CLIENT_TYPE_FRPC',
          clientId: id,
          status: probe.online ? 'STATUS_ONLINE' : 'STATUS_OFFLINE',
          ping: probe.rttMs >= 0 ? probe.rttMs : 0,
        }
      } catch {
        clients[id] = {
          clientType: body.clientType ?? 'CLIENT_TYPE_FRPC',
          clientId: id,
          status: 'STATUS_OFFLINE',
          ping: 0,
        }
      }
    }),
  )
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), clients })
})

async function count(
  db: D1Database,
  table: string,
  userId: number,
  tenantId: number,
  extra = '',
): Promise<number> {
  const where = `user_id = ? AND tenant_id = ? AND deleted_at IS NULL${extra ? ` AND ${extra}` : ''}`
  const r = await first<{ n: number }>(db, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, userId, tenantId)
  return r?.n ?? 0
}
