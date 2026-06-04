import type { Env } from '../env'

/**
 * The RPC surface of AgentHub, used by Hono handlers. Cast keeps us independent of
 * the workers-types generic-stub version.
 */
export interface AgentRpc {
  callAgent(event: string, data: Uint8Array | null, timeoutMs?: number): Promise<{ event: string; data: Uint8Array | null }>
  sendAgent(event: string, data: Uint8Array | null): Promise<boolean>
  online(): Promise<boolean>
  ping(timeoutMs?: number): Promise<{ online: boolean; rttMs: number; version: Uint8Array | null }>
}

export type AgentStub = DurableObjectStub & AgentRpc

/** Resolve the per-agent DO instance. Namespaced to avoid client/server id collisions. */
export function agentStub(env: Env, kind: 'client' | 'server', id: string): AgentStub {
  const ns = env.AGENT_HUB
  return ns.get(ns.idFromName(`${kind}:${id}`)) as unknown as AgentStub
}
