/**
 * `@agentry/api/claude-code-sandbox` (behind `AGENTRY_CLAUDE_CODE=1`): DeepSeek Harness's Claude Code subagent
 * provider (`@deepseek-ai/dsh-subagent-claude-code`) for one sandbox, mounted inside that sandbox's preset group so
 * its child CLI runs inside the sandbox through the sandbox `subprocess` service, as the sandbox user.
 *
 * DSH's provider assumes the child runs on the host, so these things are adapted here:
 * - the executable: the SDK asks to start its platform-pinned binary from the API host's `node_modules`; the
 *   sandbox's own `claude` (login shell `PATH`) starts instead, installed once when it is missing;
 * - the working directory: the provider checks the child cwd on the host (`/workspace` is not there), so it gets a
 *   host temp folder per run, mapped back to the real sandbox folder at spawn;
 * - the environment: entries that only repeat the API host's own values are dropped, so the sandbox's `HOME` and
 *   `PATH` apply; the owner's sign-in token (`CLAUDE_CODE_OAUTH_TOKEN`) is added for this one process and nowhere
 *   else; without a token the sandbox user's own `claude` login is used;
 * - readable failures, a wall-clock timeout, and a record of each run (`claude-code/runs.ts`) so it shows as a helper.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { apply as applyClaudeCode } from '@deepseek-ai/dsh-subagent-claude-code'
import { claudeCodeHost } from '../claude-code/host.ts'
import { CLAUDE_CODE_NAME, finalizeClaudeRun, type ClaudeCodeStep, type ExternalRun } from '../claude-code/runs.ts'
import { ClaudeCodeStdoutParser } from '../claude-code/stdout-steps.ts'

export const name = 'agentry-claude-code-sandbox'
export const inject = ['subagents', 'subprocess']

export interface Config {
  /** Provider name on `ctx.subagents` (unique per sandbox: the registry is Host-wide). */
  providerName: string
  /** The sandbox's owner, whose sign-in token the runs use. */
  owner: string
  /** Claude Code permission mode for every run (`bypassPermissions`: the sandbox is the boundary). */
  permissionMode?: 'dontAsk' | 'acceptEdits' | 'auto' | 'plan' | 'bypassPermissions'
}

interface SpawnSpec { argv: readonly string[]; cwd: string; env?: NodeJS.ProcessEnv | undefined; [key: string]: unknown }
interface Handle { stdout?: NodeJS.ReadableStream | undefined; stderr?: NodeJS.ReadableStream | undefined; done: Promise<{ exitCode: number | null }> }
interface SubprocessService { spawn(spec: SpawnSpec): unknown }
interface RunHandle { id: string; result: Promise<{ output: ReadonlyArray<{ type: string; text?: string }>; stopReason: string; diagnostic?: string }> }
interface StartRequest { cwd: string; signal: AbortSignal; prompt: ReadonlyArray<{ type: string; text?: string }>; parent?: { session?: { id?: unknown } }; [key: string]: unknown }
interface Provider { name: string; start?: (request: StartRequest) => Promise<RunHandle>; [key: string]: unknown }
interface RunInfo {
  cwd: string
  token: string | undefined
  command: string
  transcriptId: string
  steps: ClaudeCodeStep[]
  latest?: ExternalRun
  chain: Promise<void>
  stdoutDone: Promise<void>
  record(next: ExternalRun): Promise<void>
}

/** Append a step batch to a run whose initial record already exists; pre-start steps are included in that record. */
function flushSteps(info: RunInfo): void {
  if (info.latest?.status !== 'running') return
  void info.record({ ...info.latest, steps: [...info.steps] })
}

/** @returns the SDK's environment overlay without the entries that only repeat the API host's own values. */
export function sandboxEnv(env: NodeJS.ProcessEnv | undefined, host: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv | undefined {
  if (env === undefined) return undefined
  return Object.fromEntries(Object.entries(env).filter(([key, value]) => value === undefined ? !(key in host) || key === 'NODE_OPTIONS' || key === 'DEBUG' : host[key] !== value))
}

/** A failure the user can act on; the message is safe to show. */
export class ClaudeCodeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ClaudeCodeError'
  }
}

/**
 * The reason a run did not complete, in words the user can act on.
 * @param stopReason - DSH's stop reason.
 * @param diagnostic - DSH's safe failure facts (`Product subagent failure (stage: ...; exit code: N)`).
 * @param facts - what the wrapper knows: a token was used, the run hit the timeout.
 */
export function explainFailure(stopReason: string, diagnostic: string | undefined, facts: { signedIn: boolean; timedOut: boolean; timeoutMs: number }): string {
  if (facts.timedOut) return `Claude Code timed out after ${String(Math.round(facts.timeoutMs / 60_000))} min and was stopped.`
  if (stopReason === 'aborted') return 'Claude Code was stopped.'
  const text = diagnostic ?? ''
  if (/exit code: 127/u.test(text)) return 'Claude Code is not installed in this sandbox.'
  if (/category: limit/u.test(text)) return 'Claude Code stopped at its own turn or budget limit before it finished.'
  if (/unattended decision/u.test(text)) return 'Claude Code needed a permission that an unattended run cannot give.'
  const detail = text === '' ? '' : ` (${text.split('\n')[0]})`
  return facts.signedIn
    ? `Claude Code could not finish. Its sign-in may have expired: sign in again under Settings.${detail}`
    : `Claude Code could not finish. If it is not signed in, sign in under Settings.${detail}`
}

const textOf = (blocks: ReadonlyArray<{ type: string; text?: string }>): string => blocks.map(block => block.type === 'text' ? block.text ?? '' : '').join('')

/** Run a shell script in the sandbox's login shell and collect its output. */
async function sh(subprocess: SubprocessService, script: string, cwd: string, ms: number, env?: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string }> {
  const child = subprocess.spawn({
    argv: ['bash', '-lc', script],
    cwd,
    stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    graceMs: 1000,
    signal: AbortSignal.timeout(ms),
    ...(env === undefined ? {} : { env }),
  }) as Handle
  let out = ''
  child.stdout?.on('data', (chunk: Buffer) => { if (out.length < 64 * 1024) out += chunk.toString('utf8') })
  child.stderr?.on('data', (chunk: Buffer) => { if (out.length < 64 * 1024) out += chunk.toString('utf8') })
  try {
    return { code: (await child.done).exitCode, out }
  } catch {
    return { code: null, out }
  }
}

/**
 * Make sure the sandbox can run Claude Code: the CLI is there (installed when missing) and, without a stored token,
 * the sandbox user is signed in.
 * @returns a sentence for the answer when the CLI had to be installed, else `undefined`.
 * @throws ClaudeCodeError with the reason.
 */
export async function preflight(subprocess: SubprocessService, opts: { command: string; version: string; cwd: string; hasToken: boolean }): Promise<string | undefined> {
  let note: string | undefined
  const quoted = `'${opts.command.replace(/'/gu, `'\\''`)}'`
  if ((await sh(subprocess, `command -v ${quoted} >/dev/null 2>&1`, opts.cwd, 30_000)).code !== 0) {
    const install = await sh(subprocess, `npm install -g --prefix "$HOME/.local" @anthropic-ai/claude-code@${opts.version} 2>&1 | tail -n 5; exit \${PIPESTATUS[0]}`, opts.cwd, 5 * 60_000)
    if (install.code !== 0) throw new ClaudeCodeError(`Claude Code is not installed in this sandbox and installing it failed: ${install.out.trim().split('\n').slice(-2).join(' ').slice(0, 300) || 'no output'}`)
    note = `Claude Code was not in this sandbox, so version ${opts.version} was installed first.`
  }
  if (!opts.hasToken && (await sh(subprocess, `${quoted} auth status >/dev/null 2>&1`, opts.cwd, 30_000)).code !== 0) {
    throw new ClaudeCodeError('Claude Code is not signed in. Sign in to Claude under Settings, then try again.')
  }
  return note
}

export function apply(ctx: Context, config: Config): void {
  /** Host placeholder folder → the real sandbox folder, token, resume id and live steps, one per run. */
  const runs = new Map<string, RunInfo>()
  const subagents = (ctx as unknown as { subagents: { registerProvider(p: Provider): () => void } }).subagents
  const subprocess = (ctx as unknown as { subprocess: SubprocessService }).subprocess
  const shim = {
    logger: ctx.logger,
    subprocess: {
      spawn(spec: SpawnSpec) {
        const [, ...rawArgs] = spec.argv
        const run = runs.get(spec.cwd)
        const env = sandboxEnv(spec.env)
        const command = run?.command ?? 'claude'
        const args: string[] = []
        let supplied: string | undefined
        for (let i = 0; i < rawArgs.length; i++) {
          const arg = String(rawArgs[i])
          if (arg === '--no-session-persistence') continue
          if (arg === '--session-id') {
            supplied = String(rawArgs[++i] ?? '')
            continue
          }
          if (arg.startsWith('--session-id=')) {
            supplied = arg.slice('--session-id='.length)
            continue
          }
          args.push(arg)
        }
        if (run !== undefined) {
          if (supplied !== undefined && supplied !== '') run.transcriptId = supplied
          args.push(`--session-id=${run.transcriptId}`)
        }
        const child = subprocess.spawn({
          ...spec,
          // A login shell, so the sandbox user's PATH (~/.local/bin, where `claude` installs itself) applies.
          argv: ['bash', '-lc', `exec ${command} "$@"`, command, ...args],
          cwd: run?.cwd ?? spec.cwd,
          // The token reaches this one process only: not the sandbox's persistent environment, not a file.
          env: run?.token === undefined ? env : { ...env, CLAUDE_CODE_OAUTH_TOKEN: run.token },
        }) as Handle
        if (run === undefined || child.stdout === undefined) return child
        const parser = new ClaudeCodeStdoutParser(
          run.transcriptId,
          (added) => { run.steps.push(...added); flushSteps(run) },
          (error) => { ctx.logger.warn(`claude-code: malformed stdout line (${error instanceof Error ? error.name : 'unknown'})`) },
        )
        // DSH keeps reading the original stream; the parser is only an extra listener on it. The terminal record
        // waits for the stream to finish so a final, buffered step cannot be lost.
        let finished = false
        let resolveDone: () => void = () => undefined
        run.stdoutDone = new Promise<void>((resolve) => { resolveDone = resolve })
        const finish = (): void => {
          if (finished) return
          finished = true
          parser.end()
          resolveDone()
        }
        child.stdout.on('data', (chunk: Buffer | string) => { if (!finished) parser.write(chunk) })
        child.stdout.on('end', finish)
        child.stdout.on('close', finish)
        child.stdout.on('error', finish)
        return child
      },
    },
    subagents: {
      registerProvider(provider: Provider) {
        const start = provider.start?.bind(provider)
        const wrapped: Provider = Object.assign(Object.create(provider) as Provider, {
          start: start === undefined ? undefined : async (request: StartRequest) => {
            const host = claudeCodeHost()
            if (host === undefined) throw new ClaudeCodeError('Claude Code is not set up on this server.')
            const { command, version, timeoutMs } = host.settings
            const token = await host.token(config.owner)
            const note = await preflight(subprocess, { command, version, cwd: request.cwd, hasToken: token !== undefined })
            const placeholder = mkdtempSync(join(tmpdir(), 'agentry-claude-code-'))
            const info: RunInfo = {
              cwd: request.cwd,
              token,
              command,
              transcriptId: randomUUID(),
              steps: [],
              chain: Promise.resolve(),
              stdoutDone: Promise.resolve(),
              record(next) {
                this.latest = next
                this.chain = this.chain.then(async () => {
                  try {
                    await host.record(config.owner, next)
                  } catch (error) {
                    ctx.logger.warn(`claude-code: could not record run ${next.id}: ${String(error)}`)
                  }
                })
                return this.chain
              },
            }
            runs.set(placeholder, info)
            const abort = new AbortController()
            const stop = (): void => { abort.abort() }
            if (request.signal.aborted) stop()
            request.signal.addEventListener('abort', stop, { once: true })
            let timedOut = false
            const timer = setTimeout(() => { timedOut = true; stop() }, timeoutMs)
            const cleanup = (): void => {
              clearTimeout(timer)
              request.signal.removeEventListener('abort', stop)
              runs.delete(placeholder)
              rmSync(placeholder, { recursive: true, force: true })
            }
            let handle: RunHandle
            try {
              handle = await start({ ...request, cwd: placeholder, signal: abort.signal })
            } catch (error) {
              cleanup()
              throw error
            }
            const run: ExternalRun = {
              id: handle.id,
              object: 'external_run',
              session_id: String(request.parent?.session?.id ?? ''),
              name: CLAUDE_CODE_NAME,
              provider: 'claude-code',
              prompt: textOf(request.prompt),
              status: 'running',
              created_at: Math.floor(Date.now() / 1000),
              transcript_id: info.transcriptId,
              steps: [...info.steps],
            }
            void info.record(run)
            void handle.result.then(
              async (result) => {
                await Promise.all([info.chain, info.stdoutDone])
                const answer = textOf(result.output)
                const ok = result.stopReason === 'completed'
                const terminal: ExternalRun = {
                  ...(info.latest ?? run),
                  status: ok ? 'completed' : result.stopReason === 'aborted' && !timedOut ? 'cancelled' : 'failed',
                  closed_at: Math.floor(Date.now() / 1000),
                  steps: [...info.steps],
                  ...(ok ? {} : { error: explainFailure(result.stopReason, result.diagnostic, { signedIn: token !== undefined, timedOut, timeoutMs }) }),
                }
                await info.record(ok ? finalizeClaudeRun(terminal, answer, note) : terminal)
              },
              async (error: unknown) => {
                await Promise.all([info.chain, info.stdoutDone])
                await info.record({
                  ...(info.latest ?? run),
                  status: 'failed',
                  closed_at: Math.floor(Date.now() / 1000),
                  steps: [...info.steps],
                  error: explainFailure('error', error instanceof Error ? error.message : undefined, { signedIn: token !== undefined, timedOut, timeoutMs }),
                })
              },
            ).finally(cleanup)
            return handle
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
