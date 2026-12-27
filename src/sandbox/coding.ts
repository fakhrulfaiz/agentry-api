/**
 * `@agentry/api/coding-sandbox` (behind `AGENTRY_CODING_TOOLS`): the coding provider (`src/coding/run.ts`) for one
 * sandbox, mounted inside that sandbox's preset group so its CLI runs inside the sandbox through the sandbox
 * `subprocess` service, as the sandbox user. It is its own bundle because DSH's preset registry loads it by name;
 * what it shares with the gateway (the host, the reservations) goes through `globalThis`. It also registers the
 * `delegate` a helper uses to hand coding work on (visible only to a helper whose chat may use a coding tool).
 */
import type { Context } from '@deepseek-ai/cordis'
import { childDelegate } from '../coding/child.ts'
import { codingProvider, mountRunner, type SubprocessService } from '../coding/run.ts'

export const name = 'agentry-coding-sandbox'
export const inject = ['subagents', 'subprocess', 'tools']

export interface Config {
  /** Provider name on `ctx.subagents` (unique per sandbox: the registry is Host-wide). */
  providerName: string
  /** The sandbox's owner, whose credentials the runs use. */
  owner: string
  sandboxId: string
}

export function apply(ctx: Context, config: Config): void {
  const subagents = (ctx as unknown as { subagents: { registerProvider(provider: unknown): () => void } }).subagents
  const subprocess = (ctx as unknown as { subprocess: SubprocessService }).subprocess
  const provider = codingProvider({ name: config.providerName, owner: config.owner, sandboxId: config.sandboxId, subprocess, logger: ctx.logger })
  subagents.registerProvider(provider)
  ctx.effect(() => mountRunner(config.sandboxId, provider))
  const tool = childDelegate(ctx, config.sandboxId)
  try {
    ctx.tools.register(tool.definition)
  } catch (error: unknown) {
    // A chat that registers its own `delegate` in this scope keeps it.
    ctx.logger.debug(`coding: child delegate not registered: ${error instanceof Error ? error.message : 'error'}`)
  }
}

export default { name, inject, apply }
