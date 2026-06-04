import type { Env } from '../env'
import type { UserScope } from '../db/client'
import { all, run, nowRFC3339 } from '../db/client'
import { parseClientConfig, blobToText, serialize } from '../frp/config'
import type { ClientRow } from '../db/clients'

const FRP_AUTH_TOKEN_KEY = 'token' // defs.FRPAuthTokenKey

/**
 * Regenerate every client's frp config with the user's (possibly new) name + auth
 * token (biz/master/client/sync_tunnel.go SyncTunnel). Called after user/update so an
 * email/username/token change propagates into the clients' frpc configs + frp auth meta.
 */
export async function syncTunnel(env: Env, scope: UserScope, username: string, token: string): Promise<void> {
  const clients = await all<ClientRow>(
    env.DB,
    'SELECT * FROM clients WHERE user_id = ? AND tenant_id = ? AND deleted_at IS NULL',
    scope.userId,
    scope.tenantId,
  )
  for (const cli of clients) {
    if (!cli.config_content) continue
    const cfg = parseClientConfig(blobToText(cli.config_content))
    cfg.user = username
    cfg.metadatas = { ...((cfg.metadatas as Record<string, string>) ?? {}), [FRP_AUTH_TOKEN_KEY]: token }
    await run(
      env.DB,
      'UPDATE clients SET config_content = ?, updated_at = ? WHERE client_id = ?',
      new TextEncoder().encode(serialize(cfg)),
      nowRFC3339(),
      cli.client_id,
    )
  }
}
