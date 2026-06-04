import { newRouter, readBody } from '../http/app'
import { ok, err, RespCode, status } from '../http/envelope'
import {
  listWorkers,
  countWorkers,
  getWorker,
  getWorkerClients,
  getWorkerClientIds,
  insertWorker,
  updateWorkerRow,
  deleteWorkerRow,
  setWorkerClients,
  type WorkerRow,
} from '../db/workers'
import { getProxyConfigsByWorkerId, deleteProxyConfigByName, upsertProxyConfig, type ProxyConfigRow } from '../db/proxy'
import { getClientByClientId, type ClientRow } from '../db/clients'
import { parseClientConfig, blobToText, upsertProxy, removeProxy } from '../frp/config'
import { updateFrpc, resolveTargetClient } from '../services/update-frpc'
import { agentStub } from '../do/stub'
import { Event } from '../events'
import { encodeReq, decodeResp } from '../wire'

/**
 * Edge-worker (workerd) management (biz/master/worker/*). Reads (Phase 1) +
 * writes/control (Phase 2). create/update/remove/redeploy push CREATE/REMOVE_WORKER;
 * status awaits GET_WORKER_STATUS; install pushes INSTALL_WORKERD.
 */
export const workerRoutes = newRouter()

// Minimal default worker code (mirrors defs.DefaultCode intent).
const DEFAULT_CODE = `export default { async fetch(req) { return new Response("hello from frp-panel worker"); } };`

interface PbWorker {
  workerId?: string
  name?: string
  userId?: number
  tenantId?: number
  socket?: { name?: string; address?: string }
  codeEntry?: string
  code?: string
  configTemplate?: string
}

function toPbWorker(r: WorkerRow): PbWorker {
  let socket: { name?: string; address?: string } | undefined
  try {
    socket = r.socket ? (JSON.parse(r.socket) as { name?: string; address?: string }) : undefined
  } catch {
    socket = undefined
  }
  return {
    workerId: r.id,
    name: r.name ?? '',
    userId: r.user_id ?? 0,
    tenantId: r.tenant_id ?? 0,
    socket,
    codeEntry: r.code_entry ?? '',
    code: r.code ?? '',
    configTemplate: r.config_template ?? '',
  }
}
function toPbClientBrief(r: ClientRow) {
  return { id: r.client_id, serverId: r.server_id ?? '', comment: r.comment ?? '', stopped: !!r.stopped, originClientId: r.origin_client_id ?? '' }
}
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

// ── reads (Phase 1) ──
workerRoutes.post('/list', async (c) => {
  const b = await readBody<{ page: number; pageSize: number; keyword: string }>(c)
  const scope = c.get('scope')
  const rows = await listWorkers(c.env.DB, scope, b)
  const total = await countWorkers(c.env.DB, scope)
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), total: total?.n ?? rows.length, workers: rows.map(toPbWorker) })
})

workerRoutes.post('/get', async (c) => {
  const { workerId } = await readBody<{ workerId: string }>(c)
  if (!workerId) return ok(c, { status: status(RespCode.INVALID, 'invalid worker id') })
  const row = await getWorker(c.env.DB, c.get('scope'), workerId)
  if (!row) return ok(c, { status: status(RespCode.NOT_FOUND, 'worker not found') })
  const clients = await getWorkerClients(c.env.DB, workerId)
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), worker: toPbWorker(row), clients: clients.map(toPbClientBrief) })
})

// ── writes / control (Phase 2) ──
workerRoutes.post('/create', async (c) => {
  const b = await readBody<{ clientId: string; worker: PbWorker }>(c)
  if (!b.clientId || !b.worker) return err(c, 'invalid create worker request')
  const scope = c.get('scope')
  const client = await getClientByClientId(c.env.DB, scope, b.clientId)
  if (!client) return err(c, 'cannot get client')

  const id = b.worker.workerId || `w-${crypto.randomUUID().slice(0, 8)}`
  const name = b.worker.name || `worker-${id.slice(0, 6)}`
  const w = {
    id,
    name,
    code: b.worker.code || DEFAULT_CODE,
    codeEntry: b.worker.codeEntry || 'entry.js',
    configTemplate: b.worker.configTemplate || '',
    socket: b.worker.socket ? JSON.stringify(b.worker.socket) : null,
  }
  await insertWorker(c.env.DB, scope, w)
  await setWorkerClients(c.env.DB, id, [b.clientId])
  await agentStub(c.env, 'client', b.clientId).sendAgent(Event.CREATE_WORKER, encodeReq(Event.CREATE_WORKER, { clientId: b.clientId, worker: { ...b.worker, workerId: id, name } }))
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), workerId: id })
})

workerRoutes.post('/update', async (c) => {
  const b = await readBody<{ clientIds: string[]; worker: PbWorker }>(c)
  const worker = b.worker
  if (!worker?.workerId) return err(c, 'invalid worker id')
  const workerId = worker.workerId
  const reqClientIds = b.clientIds ?? []
  const scope = c.get('scope')
  const existing = await getWorker(c.env.DB, scope, workerId)
  if (!existing) return err(c, 'cannot get worker')

  const oldClientIds = await getWorkerClientIds(c.env.DB, workerId)
  const newClientIds = reqClientIds.length > 0 ? reqClientIds : oldClientIds
  if (reqClientIds.length > 0) await setWorkerClients(c.env.DB, workerId, reqClientIds)
  await updateWorkerRow(c.env.DB, scope, workerId, { name: worker.name, code: worker.code, configTemplate: worker.configTemplate })

  const merged = toPbWorker((await getWorker(c.env.DB, scope, workerId))!)
  for (const old of oldClientIds) {
    await agentStub(c.env, 'client', old).sendAgent(Event.REMOVE_WORKER, encodeReq(Event.REMOVE_WORKER, { clientId: old, workerId }))
  }
  for (const cid of newClientIds) {
    await agentStub(c.env, 'client', cid).sendAgent(Event.CREATE_WORKER, encodeReq(Event.CREATE_WORKER, { clientId: cid, worker: merged }))
  }
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})

workerRoutes.post('/remove', async (c) => {
  const b = await readBody<{ workerId: string; clientId: string }>(c)
  if (!b.workerId) return err(c, 'invalid worker id')
  const scope = c.get('scope')
  const existing = await getWorker(c.env.DB, scope, b.workerId)
  if (!existing) return err(c, 'cannot get worker')

  const clientIds = await getWorkerClientIds(c.env.DB, b.workerId)
  // Tear down the worker's ingress proxies: strip each from its client config
  // (push via updateFrpc) and delete the proxy_config row (proxy.DeleteProxyConfig).
  const ingress = await getProxyConfigsByWorkerId(c.env.DB, scope, b.workerId)
  for (const ing of ingress) {
    if (!ing.client_id || !ing.name) continue
    const ic = await getClientByClientId(c.env.DB, scope, ing.client_id)
    if (ic && ing.server_id) {
      const cliCfg = parseClientConfig(blobToText(ic.config_content))
      removeProxy(cliCfg, ing.name)
      await updateFrpc(c.env, scope, { clientId: ing.client_id, serverId: ing.server_id, cliCfg })
    }
    await deleteProxyConfigByName(c.env.DB, scope, ing.client_id, ing.name)
  }
  await deleteWorkerRow(c.env.DB, scope, b.workerId)
  for (const cid of clientIds) {
    await agentStub(c.env, 'client', cid).sendAgent(Event.REMOVE_WORKER, encodeReq(Event.REMOVE_WORKER, { clientId: cid, workerId: b.workerId }))
  }
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})

workerRoutes.post('/redeploy', async (c) => {
  const b = await readBody<{ workerId: string; clientIds: string[] }>(c)
  if (!b.workerId) return err(c, 'worker id is empty')
  const scope = c.get('scope')
  const existing = await getWorker(c.env.DB, scope, b.workerId)
  if (!existing) return err(c, 'cannot get worker')
  const all = await getWorkerClientIds(c.env.DB, b.workerId)
  const reqIds = b.clientIds ?? []
  const targets = reqIds.length > 0 ? all.filter((c2) => reqIds.includes(c2)) : all
  const worker = toPbWorker(existing)
  for (const cid of targets) {
    await agentStub(c.env, 'client', cid).sendAgent(Event.REMOVE_WORKER, encodeReq(Event.REMOVE_WORKER, { clientId: cid, workerId: b.workerId }))
    await agentStub(c.env, 'client', cid).sendAgent(Event.CREATE_WORKER, encodeReq(Event.CREATE_WORKER, { clientId: cid, worker }))
  }
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})

/** Live status probe across the worker's clients (awaits the agent reply). */
workerRoutes.post('/status', async (c) => {
  const { workerId } = await readBody<{ workerId: string }>(c)
  if (!workerId) return err(c, 'worker id is empty')
  const scope = c.get('scope')
  const existing = await getWorker(c.env.DB, scope, workerId)
  if (!existing) return err(c, 'cannot get worker')
  const clientIds = await getWorkerClientIds(c.env.DB, workerId)
  const workerStatus: Record<string, string> = {}
  await Promise.all(
    clientIds.map(async (cid) => {
      try {
        const r = await agentStub(c.env, 'client', cid).callAgent(Event.GET_WORKER_STATUS, encodeReq(Event.GET_WORKER_STATUS, { workerId }), 5_000)
        const decoded = decodeResp(Event.GET_WORKER_STATUS, r.data)
        workerStatus[cid] = decoded ? JSON.stringify(decoded) : 'unknown'
      } catch {
        workerStatus[cid] = 'offline'
      }
    }),
  )
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), workerStatus })
})

// NOTE: install_workerd is mounted under the CLIENT router
// (POST /api/v1/client/install_workerd) — implemented in routes/client.ts.

workerRoutes.post('/get_ingress', async (c) => {
  const { workerId } = await readBody<{ workerId: string }>(c)
  if (!workerId) return err(c, 'invalid worker id')
  const rows = await getProxyConfigsByWorkerId(c.env.DB, c.get('scope'), workerId)
  return ok(c, { status: status(RespCode.SUCCESS, 'ok'), proxyConfigs: rows.map(toPbProxyConfig) })
})

/**
 * Expose a worker via an frp HTTP ingress proxy pointing at its unix socket, then
 * push it through updateFrpc (biz/master/worker/create_worker_ingress.go).
 * NOTE: the LB group key is `lb-group-<workerId>` — deterministic per worker, so every
 * client exposing the same worker shares one group (the LB behavior Go's
 * `lb-group-<wid>-<md5(domains+subdomain)>` provides). The exact string differs from Go
 * but, on a clean start, only the consistency matters, not byte-equality.
 */
workerRoutes.post('/create_ingress', async (c) => {
  const b = await readBody<{ clientId: string; serverId: string; workerId: string }>(c)
  if (!b.clientId || !b.serverId || !b.workerId) return err(c, 'invalid request')
  const scope = c.get('scope')
  const worker = await getWorker(c.env.DB, scope, b.workerId)
  if (!worker) return err(c, 'cannot get worker')
  const client = await resolveTargetClient(c.env, scope, b.clientId, b.serverId)
  if (!client) return err(c, 'cannot get client')

  let socketAddr = ''
  try {
    socketAddr = worker.socket ? ((JSON.parse(worker.socket) as { address?: string }).address ?? '') : ''
  } catch {
    socketAddr = ''
  }
  const unixPath = '@' + socketAddr.replace(/^unix-abstract:/, '')
  const originClientId = client.origin_client_id && client.origin_client_id.length > 0 ? client.origin_client_id : client.client_id
  const name = `ingress-${b.workerId.split('-')[0]}-${originClientId}`
  const ingress = {
    name,
    type: 'http',
    annotations: { ingress: 'true', worker_id: b.workerId },
    plugin: { type: 'unix_domain_socket', unixPath },
    subdomain: b.workerId,
    loadBalancer: { group: `lb-group-${b.workerId}`, groupKey: b.workerId },
  }

  const cliCfg = parseClientConfig(blobToText(client.config_content))
  upsertProxy(cliCfg, ingress)
  const res = await updateFrpc(c.env, scope, { clientId: client.client_id, serverId: b.serverId, cliCfg })
  if (!res.ok) return err(c, res.msg ?? 'update frpc failed')
  await upsertProxyConfig(c.env.DB, scope, {
    clientId: client.client_id,
    serverId: b.serverId,
    name,
    type: 'http',
    content: JSON.stringify(ingress),
    originClientId,
    stopped: false,
    workerId: b.workerId,
  })
  return ok(c, { status: status(RespCode.SUCCESS, 'ok') })
})
