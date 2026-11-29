/**
 * `@agentry/api/claude-code-sandbox` (SPIKE, behind `AGENTRY_CLAUDE_CODE=1`): DeepSeek Harness's
 * Claude Code subagent provider (`@deepseek-ai/dsh-subagent-claude-code`) for one sandbox, mounted
 * inside that sandbox's preset group so its child CLI runs inside the sandbox through the
 * sandbox `subprocess` service, as the sandbox user, with that user's own Claude login.
 *
 * DSH's provider assumes the child runs on the host, so three things are adapted here:
 * - the executable: the SDK asks to start its platform-pinned binary from the API host's
 *   `node_modules`, which does not exist in the sandbox; the sandbox's own `claude` (on the
 *   sandbox user's login-shell `PATH`) starts instead;
 * - the working directory: the provider checks the child cwd on the host (`/workspace` is not
 *   there), so it gets a host temp folder per run, mapped back to the real sandbox folder at spawn;
 * - the environment: the SDK passes the API host's (scrubbed) environment; entries with the host's
 *   own values (`HOME`, `PATH`, ...) are dropped so the sandbox's values apply, and only what the
 *   SDK added or removed is kept.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { apply as applyClaudeCode } from '@deepseek-ai/dsh-subagent-claude-code'

export const name = 'agentry-claude-code-sandbox'
export const inject = ['subagents', 'subprocess']

export interface Config {
  /** Provider name on `ctx.subagents` (unique per sandbox: the registry is Host-wide). */
  providerName: string
  /** Claude Code permission mode for every run (`bypassPermissions`: the sandbox is the boundary). */
  permissionMode?: 'dontAsk' | 'acceptEdits' | 'auto' | 'plan' | 'bypassPermissions'
  /** Command started in the sandbox's login shell in place of the host payload (default `claude`). */
  command?: string
}

interface SpawnSpec { argv: readonly string[]; cwd: string; env?: NodeJS.ProcessEnv | undefined; [key: string]: unknown }
interface Provider { name: string; start?: (request: { cwd: string; [key: string]: unknown }) => Promise<unknown>; [key: string]: unknown }

/** @returns the SDK's environment overlay without the entries that only repeat the API host's own values. */
export function sandboxEnv(env: NodeJS.ProcessEnv | undefined, host: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv | undefined {
  if (env === undefined) return undefined
  return Object.fromEntries(Object.entries(env).filter(([key, value]) => value === undefined ? !(key in host) || key === 'NODE_OPTIONS' || key === 'DEBUG' : host[key] !== value))
}

export function apply(ctx: Context, config: Config): void {
  const command = config.command ?? 'claude'
  /** Host placeholder folder → real sandbox folder, one per live run. */
  const cwdMap = new Map<string, string>()
  const subagents = (ctx as unknown as { subagents: { registerProvider(p: Provider): () => void } }).subagents
  const subprocess = (ctx as unknown as { subprocess: { spawn(spec: SpawnSpec): unknown } }).subprocess
  const shim = {
    logger: ctx.logger,
    subprocess: {
      spawn(spec: SpawnSpec) {
        const [, ...args] = spec.argv
        return subprocess.spawn({
          ...spec,
          // A login shell, so the sandbox user's PATH (~/.local/bin, where `claude` installs itself) applies.
          argv: ['bash', '-lc', `exec ${command} "$@"`, command, ...args],
          cwd: cwdMap.get(spec.cwd) ?? spec.cwd,
          env: sandboxEnv(spec.env),
        })
      },
    },
    subagents: {
      registerProvider(provider: Provider) {
        const start = provider.start?.bind(provider)
        const wrapped: Provider = Object.assign(Object.create(provider) as Provider, {
          start: start === undefined ? undefined : async (request: { cwd: string }) => {
            const placeholder = mkdtempSync(join(tmpdir(), 'agentry-claude-code-'))
            cwdMap.set(placeholder, request.cwd)
            const cleanup = () => { cwdMap.delete(placeholder); rmSync(placeholder, { recursive: true, force: true }) }
            try {
              const run = await start({ ...request, cwd: placeholder }) as { result: Promise<unknown> }
              void run.result.finally(cleanup)
              return run
            } catch (error) {
              cleanup()
              throw error
            }
          },
        })
        return subagents.registerProvider(wrapped)
      },
    },
  }
  applyClaudeCode(shim as unknown as Context, {
    providerName: config.providerName,
    permissionMode: config.permissionMode ?? 'bypassPermissions',
    env: {},
    disposeGraceMs: 3000,
  })
}

export default { name, inject, apply }
