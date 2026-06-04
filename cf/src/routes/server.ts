import { newRouter, readBody } from '../http/app'
import { ok, err, RespCode, status } from '../http/envelope'
import { getServerByServerId, listServers, createServer, deleteServer, type ServerRow } from '../db/servers'

/** Mirrors utils.IsClientIDPermited (whitelist alnum + - + _). */
const isIdValid = (id: string): boolean => /^[a-zA-Z0-9_-]+$/.test(id)

export const serverRoutes = newRouter()

function blobToString(b: ArrayBuffer | null): string {
  return b ? new TextDecoder().decode(new Uint8Array(b)) : ''
}

/** ServerRow -> common.Server (protobuf-ts camelCase). */
function toPbServer(r: ServerRow) {
  let frpsUrls: string[] = []
  try {
    frpsUrls = r.frps_urls ? (JSON.parse(r.frps_urls) as string[]) : []
  } catch {
    frpsUrls = []
  }
  return {
    id: r.server_id,
    secret: r.connect_secret,
    ip: r.server_ip ?? '',
    config: blobToString(r.config_content),
    comment: r.comment ?? '',
    frpsUrls,
  }
}

serverRoutes.post('/get', async (c) => {
  const { serverId } = await readBody<{ serverId: string }>(c)
  if (!serverId) return ok(c, { status: status(RespCode.INVALID, 'invalid server id') })
  const row = await getServerByServerId(c.env.DB, c.get('scope'), serverId)
  if (!row) return ok(c, { status: status(RespCode.NOT_FOUND, 'server not found') })
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), server: toPbServer(row) })
})

serverRoutes.post('/list', async (c) => {
  const rows = await listServers(c.env.DB, c.get('scope'))
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), servers: rows.map(toPbServer), total: rows.length })
})

/** Create a server row. server_id is the global id `<username>.s.<serverId>`. */
serverRoutes.post('/init', async (c) => {
  const b = await readBody<{ serverId: string; serverIp: string; comment: string }>(c)
  if (!b.serverId || !b.serverIp || !isIdValid(b.serverId)) {
    return ok(c, { status: status(RespCode.INVALID, 'request invalid') })
  }
  const user = c.get('user')
  const globalServerId = `${user.user_name}.s.${b.serverId}`
  const secret = crypto.randomUUID()
  try {
    await createServer(c.env.DB, c.get('scope'), { serverId: globalServerId, connectSecret: secret, serverIp: b.serverIp, comment: b.comment })
  } catch (e) {
    return err(c, `cannot create server: ${(e as Error).message}`)
  }
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), serverId: globalServerId })
})

serverRoutes.post('/delete', async (c) => {
  const { serverId } = await readBody<{ serverId: string }>(c)
  if (!serverId) return ok(c, { status: status(RespCode.INVALID, 'invalid server id') })
  await deleteServer(c.env.DB, c.get('scope'), serverId)
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})
