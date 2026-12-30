/**
 * Try an ACP agent's command on This computer without giving it a task: start it with the host allow-list environment
 * (plus the person's own variables for it) in an empty temporary folder, `initialize`, open one promptless session, read
 * the models it offers, and end it and its process group. Used by "Add agent" to say ok, needs sign in, or what failed.
 * Never logs or returns an environment value.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute as isAbsolutePosix, join } from 'node:path'
import { win32 } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { client, methods, ndJsonStream, PROTOCOL_VERSION, type SessionConfigOption } from '@agentclientprotocol/sdk'
import { hostProcessEnv } from '../local/host-env.ts'
import { isAuthRequired, realAcpSpawn, type AcpSpawn } from './acp.ts'
import { confineAcp, type AcpConfiner } from './acp-confine.ts'
import { acpCommands, type BrainCommand } from './brain-commands.ts'
import type { HarnessModel, ModelsState } from './harness.ts'
import { findOnPath } from './host-target.ts'

export interface AcpCheckResult {
  ok: boolean
  name?: string
  version?: string
  models?: HarnessModel[]
  models_state?: ModelsState
  /** The model used when none is chosen, in words, when the agent says. */
  default_model?: string
  /** The agent's own commands, when it tells them (`brain-commands.ts`). */
  commands?: BrainCommand[]
  needs_sign_in?: boolean
  error?: string
}

export interface AcpCheckInput {
  command: string
  args: readonly string[]
  /** The person's own variables for the agent (a model key, a base URL). */
  env: Readonly<Record<string, string>>
  platform?: NodeJS.Platform
  /** The API's environment, the source of the allow-list. */
  source?: Record<string, string | undefined>
  spawn?: AcpSpawn
  /**
   * DSH's `ctx.sandbox`: the agent is started under its write fence, as a run is (`acp-confine.ts`), with the temporary
   * folder as its folder. Required for a real start: without it (or when it cannot run) the check says so and starts nothing.
   * Absent only with an injected `spawn` (tests).
   */
  confine?: AcpConfiner | undefined
  /** The whole check is ended after this long (default 20 s). */
  /** How long to wait for the agent's commands after its session is there (default 1.5 s). */
  commandsMs?: number
  timeoutMs?: number
  exists?: (path: string) => boolean
}

/** @returns the models of the agent's `model` select option. */
export function modelsOf(options: readonly SessionConfigOption[] | null | undefined): HarnessModel[] {
  for (const option of options ?? []) {
    if (option.type !== 'select' || (option.category !== 'model' && option.id !== 'model')) continue
    return option.options.flatMap(entry => 'options' in entry ? entry.options : [entry]).map(entry => ({ id: entry.value, label: entry.name }))
  }
  return []
}

/** @returns the name of the model a new session starts on. */
function defaultModelOf(options: readonly SessionConfigOption[] | null | undefined, models: readonly HarnessModel[]): string | undefined {
  const option = (options ?? []).find(entry => entry.type === 'select' && (entry.category === 'model' || entry.id === 'model'))
  return models.find(model => model.id === option?.currentValue)?.label
}

/** End the program and everything it started. */
export function killGroup(pid: number | undefined, platform: NodeJS.Platform, kill: () => void): void {
  try {
    if (pid !== undefined && platform === 'win32') { spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).once('error', () => undefined); return }
    if (pid !== undefined) { process.kill(-pid, 'SIGKILL'); return }
    kill()
  } catch {
    try { kill() } catch { /* gone */ }
  }
}

/** @returns what the agent said; never throws. */
export async function checkAcpCommand(input: AcpCheckInput): Promise<AcpCheckResult> {
  const platform = input.platform ?? process.platform
  const source = input.source ?? process.env
  const exists = input.exists ?? existsSync
  let env: Record<string, string>
  try {
    env = { ...hostProcessEnv(platform, source), ...input.env }
  } catch {
    return { ok: false, error: 'The environment could not be prepared.' }
  }
  const absolute = platform === 'win32' ? win32.isAbsolute(input.command) : isAbsolutePosix(input.command)
  const path = absolute ? (exists(input.command) ? input.command : undefined) : findOnPath(input.command, env['PATH'] ?? '', platform, exists, source['PATHEXT'])
  if (path === undefined) return { ok: false, error: `"${input.command}" was not found on this computer.` }

  let folder: string | undefined
  try {
    folder = await mkdtemp(join(tmpdir(), 'agentry-acp-check-'))
  } catch {
    return { ok: false, error: 'A temporary folder could not be made.' }
  }
  let child: ReturnType<AcpSpawn>
  try {
    let program = path
    let programArgs: readonly string[] = input.args
    if (input.confine !== undefined || input.spawn === undefined) {
      const stateName = (input.command.split(/[\\/]/u).pop() ?? '').replace(/\.[A-Za-z]+$/u, '')
      try {
        const wrapped = await confineAcp(input.confine, stateName, path, input.args, folder)
        program = wrapped.path
        programArgs = wrapped.args
      } catch (error: unknown) {
        await rm(folder, { recursive: true, force: true }).catch(() => undefined)
        return { ok: false, error: `The agent was not started: ${error instanceof Error ? error.message.replace(/^tier_unavailable:\s*/u, '') : 'the sandbox that confines it is not available'}` }
      }
    }
    child = (input.spawn ?? realAcpSpawn)(program, programArgs, { cwd: folder, env, platform })
  } catch (error: unknown) {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined)
    return { ok: false, error: `The command could not be started: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'}.` }
  }
  let exited = false
  let spawnError: Error | undefined
  let tail = ''
  let endMessage: string | undefined
  const gone = new Promise<never>((_, reject) => {
    child.once('exit', (code: number | null) => { exited = true; endMessage = `The command ended${code === null ? '' : ` (exit code ${String(code)})`}.${lastLine(tail)}`; reject(new Error(endMessage)) })
    child.once('error', (error: Error) => { exited = true; spawnError = error; reject(error) })
  })
  gone.catch(() => undefined)
  child.stderr?.on('data', (chunk: Buffer | string) => { tail = (tail + chunk.toString()).slice(-2048) })
  child.stderr?.on('error', () => undefined)
  child.stdin?.on('error', () => undefined)

  const timeoutMs = input.timeoutMs ?? 20_000
  let toldCommands: (commands: BrainCommand[]) => void = () => undefined
  const told = new Promise<BrainCommand[]>((resolve) => { toldCommands = resolve })
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new TimedOut()) }, timeoutMs); timer.unref() })
  late.catch(() => undefined)
  const connection = client({ name: 'agentry' }).onNotification(methods.client.session.update, ({ params }) => {
    if (params.update.sessionUpdate === 'available_commands_update') toldCommands(acpCommands(params.update.availableCommands))
  }).connect(ndJsonStream(Writable.toWeb(child.stdin as Writable) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout as Readable) as ReadableStream<Uint8Array>))
  const dropped = new Promise<never>((_, reject) => { void connection.closed.then(() => { reject(new Error('The connection closed.')) }) })
  dropped.catch(() => undefined)
  try {
    const hello = await Promise.race([connection.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }), gone, dropped, late])
    const info = hello.agentInfo
    const name = info?.title ?? info?.name
    const base = { ...(name === undefined || name === null ? {} : { name }), ...(info?.version === undefined || info.version === null ? {} : { version: info.version }) }
    try {
      const created = await Promise.race([connection.agent.request(methods.agent.session.new, { cwd: folder, mcpServers: [] }), gone, dropped, late])
      const models = modelsOf(created.configOptions)
      // It tells them right after the session is there, or never.
      const commands = await Promise.race([told, gone, dropped, new Promise<undefined>(resolve => setTimeout(resolve, input.commandsMs ?? 1500, undefined))]).catch(() => undefined)
      const used = defaultModelOf(created.configOptions, models)
      return { ok: true, ...base, models, models_state: 'confirmed', ...(commands === undefined || commands.length === 0 ? {} : { commands }), ...(used === undefined ? {} : { default_model: used }) }
    } catch (error: unknown) {
      if (isAuthRequired(error)) return { ok: false, ...base, needs_sign_in: true, models_state: 'signedOut', error: 'The agent needs you to sign in. Run it in a terminal once.' }
      throw error
    }
  } catch (error: unknown) {
    if (error instanceof TimedOut) return { ok: false, models_state: 'timedOut', error: `The agent did not answer within ${String(Math.round(timeoutMs / 1000))} seconds.` }
    // A command that ends right away may be seen as a closed connection first: give its exit a moment, then say that.
    for (let waited = 0; !exited && waited < 500 && !(error instanceof TimedOut); waited += 25) await new Promise<void>(resolve => setTimeout(resolve, 25))
    if (endMessage !== undefined && spawnError === undefined && !isAuthRequired(error)) return { ok: false, models_state: 'failed', error: endMessage }
    if (spawnError !== undefined) return { ok: false, models_state: 'failed', error: (spawnError as NodeJS.ErrnoException).code === 'ENOENT' ? `"${input.command}" was not found on this computer.` : `The command could not be started: ${spawnError.message.slice(0, 200)}` }
    if (isAuthRequired(error)) return { ok: false, needs_sign_in: true, models_state: 'signedOut', error: 'The agent needs you to sign in. Run it in a terminal once.' }
    return { ok: false, models_state: 'failed', error: `The agent did not answer over ACP: ${error instanceof Error ? error.message.slice(0, 240) : 'unknown error'}` }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    try { connection.close() } catch { /* closed */ }
    if (!exited) try { child.stdin?.end() } catch { /* closed */ }
    killGroup(child.pid, platform, () => { child.kill('SIGKILL') })
    await rm(folder, { recursive: true, force: true }).catch(() => undefined)
  }
}

class TimedOut extends Error {}

function lastLine(tail: string): string {
  const line = tail.trim().split('\n').at(-1)?.trim() ?? ''
  return line === '' ? '' : ` ${line.slice(0, 200)}`
}
