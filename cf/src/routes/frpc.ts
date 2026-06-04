import { newRouter, readBody } from '../http/app'
import { ok, err, RespCode, status } from '../http/envelope'
import { setStopped } from '../db/clients'
import { agentStub } from '../do/stub'
import { Event } from '../events'
import { encodeReq } from '../wire'
import { b64ToText, parseClientConfig } from '../frp/config'
import { updateFrpc } from '../services/update-frpc'

/**
 * frpc control. Pattern (biz/master/client/*): mutate DB state, then push the event
 * to the agent over the DO. The Go handlers push START/STOP async and return SUCCESS
 * immediately without awaiting — we mirror that with sendAgent (fire-and-forget).
 * Switch to callAgent(...) if you want to surface the agent's reply/timeout.
 */
export const frpcRoutes = newRouter()

frpcRoutes.post('/start', async (c) => {
  const { clientId } = await readBody<{ clientId: string }>(c)
  if (!clientId) return ok(c, { status: status(RespCode.INVALID, 'invalid client id') })
  await setStopped(c.env.DB, c.get('scope'), clientId, false)
  await agentStub(c.env, 'client', clientId).sendAgent(Event.START_FRPC, encodeReq(Event.START_FRPC, { clientId }))
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})

frpcRoutes.post('/stop', async (c) => {
  const { clientId } = await readBody<{ clientId: string }>(c)
  if (!clientId) return ok(c, { status: status(RespCode.INVALID, 'invalid client id') })
  await setStopped(c.env.DB, c.get('scope'), clientId, true)
  await agentStub(c.env, 'client', clientId).sendAgent(Event.STOP_FRPC, encodeReq(Event.STOP_FRPC, { clientId }))
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})

/** UpdateFRPCRequest {clientId, serverId, config(bytes), comment, frpsUrl} → updateFrpc. */
frpcRoutes.post('/update', async (c) => {
  const b = await readBody<{ clientId: string; serverId: string; config: string; comment: string; frpsUrl: string }>(c)
  if (!b.clientId || !b.serverId) return ok(c, { status: status(RespCode.INVALID, 'invalid client/server id') })
  const cliCfg = b.config ? parseClientConfig(b64ToText(b.config)) : {}
  const res = await updateFrpc(c.env, c.get('scope'), {
    clientId: b.clientId,
    serverId: b.serverId,
    cliCfg,
    comment: b.comment,
    frpsUrl: b.frpsUrl,
  })
  if (!res.ok) return err(c, res.msg ?? 'update frpc failed')
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})

frpcRoutes.post('/delete', async (c) => {
  const body = await readBody<{ clientId: string }>(c)
  if (!body.clientId) return ok(c, { status: status(RespCode.INVALID, 'invalid client id') })
  await agentStub(c.env, 'client', body.clientId).sendAgent(Event.REMOVE_FRPC, encodeReq(Event.REMOVE_FRPC, body))
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})
