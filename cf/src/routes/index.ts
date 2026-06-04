import { newRouter } from '../http/app'
import { jwtAuth, authCtx, rbac } from '../middleware/auth'
import { authRoutes } from './auth'
import { userRoutes } from './user'
import { platformRoutes } from './platform'
import { clientRoutes } from './client'
import { serverRoutes } from './server'
import { frpcRoutes } from './frpc'
import { frpsRoutes } from './frps'
import { proxyRoutes } from './proxy'
import { workerRoutes } from './worker'
import { wgRoutes } from './wg'
import { streamRoutes } from './stream'
import { agentRoutes } from './agent'
import { first } from '../db/client'

/** The full application router. Mirrors biz/master/handler.go:29 1:1. */
export const app = newRouter()

// ── frps multiuser auth webhook (root, NOT enveloped) ─────────────────────────
// plain JSON in/out (fatedier frp plugin.Request/Response). biz/master/auth/handler.go.
app.post('/auth', async (c) => {
  const body = await c.req
    .json<{ content?: { user?: string; metas?: { token?: string } } }>()
    .catch(() => ({}) as { content?: { user?: string; metas?: { token?: string } } })
  const token = body.content?.metas?.token ?? ''
  const row = token
    ? await first<{ user_id: number }>(c.env.DB, 'SELECT user_id FROM users WHERE token = ? AND deleted_at IS NULL', token)
    : null
  if (!row) return c.json({ reject: true, reject_reason: 'invalid token' })
  return c.json({ reject: false, unchange: true })
})

// ── /api/v1 ───────────────────────────────────────────────────────────────────
const api = newRouter()

// unauthenticated bootstrap (registered first so the authed group never shadows it)
api.route('/v1/auth', authRoutes)

// authenticated group: jwt → authCtx → rbac
const v1 = newRouter()
v1.use('*', jwtAuth, authCtx, rbac)
v1.route('/user', userRoutes)
v1.route('/platform', platformRoutes)
v1.route('/client', clientRoutes)
v1.route('/server', serverRoutes)
v1.route('/frpc', frpcRoutes)
v1.route('/frps', frpsRoutes)
v1.route('/proxy', proxyRoutes)
v1.route('/worker', workerRoutes)
v1.route('/wg', wgRoutes)
v1.route('/', streamRoutes) // GET /log, GET /pty/:clientID
api.route('/v1', v1)

app.route('/api', api)

// ── agent transport (id+secret auth, not JWT) ───────────────────────────────
app.route('/agent', agentRoutes)
