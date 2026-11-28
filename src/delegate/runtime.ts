/**
 * `@agentry/api/delegate-runtime`: the plugin row inside a saved agent's
 * delegation preset. It mounts that agent's own session composition into the
 * child scope, minus the delegation tool and parent-session-bound state.
 */
import type { Context } from '@deepseek-ai/cordis'
import { delegateRuntimeHost, type DelegateRuntimeConfig } from './host.ts'

export const name = 'agentry-delegate-runtime'
/** Services the agent setup reads from the child scope; without them Cordis refuses the property reads. */
export const inject = ['tools', 'systemPrompt']
export type Config = DelegateRuntimeConfig

/**
 * @param ctx - the child agent's scoped context.
 * @param config - owner, saved agent id and any inherited sandbox.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const host = delegateRuntimeHost()
  if (host === undefined) throw new Error('the Agentry API is not running in this process; delegation is unavailable')
  await host.applySetup(ctx, config)
}

export default { name, inject, apply }
