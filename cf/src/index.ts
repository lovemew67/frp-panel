import type { Env } from './env'
import { app } from './routes'
import { collectDailyStats } from './cron'

export { AgentHub } from './do/agent-hub'

/** Paths the Worker handles; everything else is a static asset (SPA fallback). */
function isWorkerPath(pathname: string): boolean {
  return (
    pathname === '/auth' ||
    pathname.startsWith('/api/') ||
    pathname.startsWith('/agent/')
  )
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (isWorkerPath(pathname)) {
      return app.fetch(request, env, ctx)
    }
    // Static frontend (www/out) with single-page-application not_found_handling.
    return env.ASSETS.fetch(request)
  },

  // Cron Trigger "0 3 * * *" — daily proxy-stats rollup (replaces gocron job).
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(collectDailyStats(env))
  },
} satisfies ExportedHandler<Env>
