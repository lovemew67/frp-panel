import { newRouter, readBody } from '../http/app'
import { ok, err, RespCode, status } from '../http/envelope'
import { agentStub } from '../do/stub'
import { Event } from '../events'
import { encodeReq } from '../wire'
import { getServerByServerId, updateServerConfig } from '../db/servers'
import { b64ToText } from '../frp/config'

/**
 * frps control (biz/master/server/*). update persists the server config_content +
 * addressing then pushes EVENT_UPDATE_FRPS; delete pushes EVENT_REMOVE_FRPS.
 */
export const frpsRoutes = newRouter()

/** UpdateFRPSRequest {serverId, config(bytes), comment, serverIp, frpsUrls[]}. */
frpsRoutes.post('/update', async (c) => {
  const b = await readBody<{ serverId: string; config: string; comment: string; serverIp: string; frpsUrls: string[] }>(c)
  if (!b.serverId) return ok(c, { status: status(RespCode.INVALID, 'invalid server id') })
  const scope = c.get('scope')
  const server = await getServerByServerId(c.env.DB, scope, b.serverId)
  if (!server) return err(c, 'cannot get server')

  const configText = b.config ? b64ToText(b.config) : new TextDecoder().decode(new Uint8Array(server.config_content ?? new ArrayBuffer(0)))
  await updateServerConfig(c.env.DB, scope, b.serverId, {
    configContent: configText,
    serverIp: b.serverIp,
    frpsUrls: b.frpsUrls,
    comment: b.comment,
  })
  try {
    await agentStub(c.env, 'server', b.serverId).sendAgent(
      Event.UPDATE_FRPS,
      encodeReq(Event.UPDATE_FRPS, { serverId: b.serverId, config: configText }),
    )
  } catch {
    /* agent offline — config persisted, applied on reconnect */
  }
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})

frpsRoutes.post('/delete', async (c) => {
  const b = await readBody<{ serverId: string }>(c)
  if (!b.serverId) return ok(c, { status: status(RespCode.INVALID, 'invalid server id') })
  await agentStub(c.env, 'server', b.serverId).sendAgent(Event.REMOVE_FRPS, encodeReq(Event.REMOVE_FRPS, { serverId: b.serverId }))
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})
