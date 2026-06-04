import { newRouter } from '../http/app'
import { agentStub } from '../do/stub'

/**
 * Streaming endpoints, forwarded to the per-agent DO which owns the bridge:
 *   GET /log?id=<clientId>&pkgs=<csv>   → SSE of base64 log lines (DO fans
 *       EVENT_STREAM_LOG_DATA from the agent control socket into the stream).
 *   GET /pty/:clientID?height=&width=   → WebSocket bridged to the agent control
 *       socket via EVENT_PTY_DATA/RESIZE/DONE.
 * Both sit under the authenticated /api/v1 group; the jwt middleware accepts the
 * cookie / ?token (EventSource & WebSocket can't set the Bearer header). See docs/cf/02.
 */
export const streamRoutes = newRouter()

streamRoutes.get('/log', (c) => {
  const id = c.req.query('id') ?? ''
  if (!id) return c.text('missing id', 400)
  return agentStub(c.env, 'client', id).fetch(c.req.raw)
})

streamRoutes.get('/pty/:clientID', (c) => {
  if (c.req.header('Upgrade') !== 'websocket') return c.text('expected websocket', 426)
  const id = c.req.param('clientID')
  return agentStub(c.env, 'client', id).fetch(c.req.raw)
})
