import { newRouter, readBody } from '../http/app'
import { ok, err, RespCode, status } from '../http/envelope'
import { getClientByClientId, listClients, countClients, type ClientRow } from '../db/clients'
import { run, nowRFC3339 } from '../db/client'
import { agentStub } from '../do/stub'
import { Event } from '../events'
import { encodeReq } from '../wire'

export const clientRoutes = newRouter()

function blobToString(b: ArrayBuffer | null): string {
  if (!b) return ''
  return new TextDecoder().decode(new Uint8Array(b))
}

/** ClientRow -> common.Client (protobuf-ts camelCase JSON). */
function toPbClient(r: ClientRow) {
  return {
    id: r.client_id,
    secret: r.connect_secret,
    config: blobToString(r.config_content),
    comment: r.comment ?? '',
    serverId: r.server_id ?? '',
    stopped: !!r.stopped,
    originClientId: r.origin_client_id ?? '',
    frpsUrl: r.frps_url ?? '',
    ephemeral: !!r.ephemeral,
    lastSeenAt: r.last_seen_at ? Date.parse(r.last_seen_at) : 0,
  }
}

clientRoutes.post('/get', async (c) => {
  const { clientId } = await readBody<{ clientId: string }>(c)
  if (!clientId) return ok(c, { status: status(RespCode.INVALID, 'invalid client id') })
  const row = await getClientByClientId(c.env.DB, c.get('scope'), clientId)
  if (!row) return ok(c, { status: status(RespCode.NOT_FOUND, 'client not found') })
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), client: toPbClient(row) })
})

clientRoutes.post('/list', async (c) => {
  const body = await readBody<{ page: number; pageSize: number; keyword: string }>(c)
  const scope = c.get('scope')
  const rows = await listClients(c.env.DB, scope, body.page ?? 1, body.pageSize ?? 10, body.keyword ?? '')
  const total = await countClients(c.env.DB, scope, body.keyword ?? '')
  return ok(c, {
    status: status(RespCode.SUCCESS, 'ok'),
    clients: rows.map(toPbClient),
    total,
  })
})

/** Create a client row. client_id is the global id `<username>.c.<clientId>`. */
clientRoutes.post('/init', async (c) => {
  const body = await readBody<{ clientId: string; ephemeral: boolean }>(c)
  if (!body.clientId || !/^[a-zA-Z0-9_-]+$/.test(body.clientId)) {
    return ok(c, { status: status(RespCode.INVALID, 'request invalid') })
  }
  const s = c.get('scope')
  const clientId = `${c.get('user').user_name}.c.${body.clientId}`
  const secret = crypto.randomUUID()
  const ts = nowRFC3339()
  try {
    await run(
      c.env.DB,
      `INSERT INTO clients (client_id, tenant_id, user_id, connect_secret, ephemeral, stopped, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      clientId,
      s.tenantId,
      s.userId,
      secret,
      body.ephemeral ? 1 : 0,
      ts,
      ts,
    )
  } catch (e) {
    return err(c, `cannot create client: ${(e as Error).message}`)
  }
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), clientId, clientSecret: secret })
})

clientRoutes.post('/delete', async (c) => {
  const { clientId } = await readBody<{ clientId: string }>(c)
  if (!clientId) return ok(c, { status: status(RespCode.INVALID, 'invalid client id') })
  const s = c.get('scope')
  // hard delete, matching the Go DAO (.Unscoped()), scoped + including shadows.
  await run(
    c.env.DB,
    'DELETE FROM clients WHERE (client_id = ? OR origin_client_id = ?) AND user_id = ? AND tenant_id = ?',
    clientId,
    clientId,
    s.userId,
    s.tenantId,
  )
  await run(c.env.DB, 'DELETE FROM proxy_config WHERE client_id = ? AND user_id = ? AND tenant_id = ?', clientId, s.userId, s.tenantId)
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})

/** InstallWorkerdRequest {clientId, downloadUrl} → push EVENT_INSTALL_WORKERD. */
clientRoutes.post('/install_workerd', async (c) => {
  const b = await readBody<{ clientId: string; downloadUrl: string }>(c)
  if (!b.clientId) return ok(c, { status: status(RespCode.INVALID, 'invalid client id') })
  await agentStub(c.env, 'client', b.clientId).sendAgent(Event.INSTALL_WORKERD, encodeReq(Event.INSTALL_WORKERD, { clientId: b.clientId, downloadUrl: b.downloadUrl }))
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})

/** OTA self-upgrade: push EVENT_UPGRADE_FRPP to the agent. */
clientRoutes.post('/upgrade', async (c) => {
  const body = await readBody<{ clientId: string }>(c)
  if (!body.clientId) return ok(c, { status: status(RespCode.INVALID, 'invalid client id') })
  try {
    await agentStub(c.env, 'client', body.clientId).callAgent(Event.UPGRADE_FRPP, encodeReq(Event.UPGRADE_FRPP, body))
    return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
  } catch (e) {
    return err(c, `upgrade failed: ${(e as Error).message}`)
  }
})
