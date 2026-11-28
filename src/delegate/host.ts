/**
 * Server-side bridge between the gateway and `@agentry/api/delegate-runtime`.
 * Preset plugins mount in their own Cordis scopes but share this process, so
 * the host is carried on a well-known symbol — never in a preset row where it
 * could reach the browser or a session record.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { InheritedSandbox } from '../agent-setup.ts'

/** Config carried by one delegated child's preset row. */
export interface DelegateRuntimeConfig {
  owner: string
  agentId: string
  sandbox?: InheritedSandbox
}

/** What the runtime plugin needs from the running API. */
export interface DelegateRuntimeHost {
  /** Mount the target agent's setup into a child scope. */
  applySetup(agentCtx: Context, config: DelegateRuntimeConfig): Promise<void>
}

const HOST = Symbol.for('agentry.delegate.host')

/** Publish the host while the API plugin is live. */
export function setDelegateRuntimeHost(host: DelegateRuntimeHost | undefined): void {
  ;(globalThis as Record<symbol, unknown>)[HOST] = host
}

/** @returns the live host, or `undefined` outside an API process. */
export function delegateRuntimeHost(): DelegateRuntimeHost | undefined {
  return (globalThis as Record<symbol, unknown>)[HOST] as DelegateRuntimeHost | undefined
}
