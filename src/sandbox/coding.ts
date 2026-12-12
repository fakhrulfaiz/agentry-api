/**
 * `@agentry/api/coding-sandbox` (behind `AGENTRY_CODING_TOOLS`): the coding provider (`src/coding/run.ts`) for one
 * sandbox, mounted inside that sandbox's preset group so its CLI runs inside the sandbox through the sandbox
 * `subprocess` service, as the sandbox user. It is its own bundle because DSH's preset registry loads it by name;
 * what it shares with the gateway (the host, the reservations) goes through `globalThis`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { codingProvider, type SubprocessService } from '../coding/run.ts'

export const name = 'agentry-coding-sandbox'
export const inject = ['subagents', 'subprocess']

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
  subagents.registerProvider(codingProvider({ name: config.providerName, owner: config.owner, sandboxId: config.sandboxId, subprocess, logger: ctx.logger }))
}

export default { name, inject, apply }
