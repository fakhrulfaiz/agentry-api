/**
 * The models Claude Code and Codex offer, read from the program itself without a prompt, so it costs nothing: Claude
 * Code's control channel (`initialize`, then `get_settings` for the model it would use), Codex's `app-server`
 * (`model/list`, `config/read`, `account/read`). DSH has neither: its Codex and Claude Code providers only run tasks.
 *
 * With `credential` absent the program runs with the person's own login on this computer, as a run there does. With one
 * (the owner's stored sign-in, on a server) it runs in a throwaway home, so nothing of it stays and nobody's own login is
 * touched. Never logs or returns a credential or a setting's value.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { hostProcessEnv } from '../local/host-env.ts'
import { killGroup, type AcpCheckResult } from './acp-check.ts'
import { realAcpSpawn, type AcpSpawn } from './acp.ts'
import { ADAPTERS } from './adapter.ts'
import { claudeCommands, type BrainCommand } from './brain-commands.ts'
import type { HarnessModel } from './harness.ts'

/** The tools whose program lists its models this way. */
export type CliTool = 'claude-code' | 'codex'
export const isCliTool = (id: string): id is CliTool => id === 'claude-code' || id === 'codex'

export interface CliModelsInput {
  tool: CliTool
  /** The program's full path. */
  path: string
  /** The owner's stored sign-in; absent: the login the program has on this computer. */
  credential?: string | undefined
  platform?: NodeJS.Platform
  /** The API's environment, the source of the allow-list. */
  source?: Record<string, string | undefined>
  spawn?: AcpSpawn
  /** The whole look is ended after this long (default 20 s). */
  timeoutMs?: number
}

type Json = Record<string, unknown>
const object = (value: unknown): Json => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : {}
const text = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined
const rows = (value: unknown): Json[] => Array.isArray(value) ? value.map(object) : []

// No MCP server of the person's and no hook is started, and no session file is written.
const CLAUDE_ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--settings', JSON.stringify({ disableAllHooks: true })]
// MCP servers and session files belong to a thread, and none is started.
const CODEX_ARGS = ['-c', 'cli_auth_credentials_store="file"', 'app-server']

interface Found { models: HarnessModel[]; commands?: BrainCommand[]; default_model?: string; signedOut?: boolean }
type Ask = (id: number, message: Json) => Promise<Json>

/** "Opus 5.6 · For complex work": the words before the dot name the model in full where the name alone says only "Opus". */
function claudeName(row: Json): string {
  const name = text(row['displayName']) ?? String(row['value'])
  const lead = text(row['description'])?.split(' · ')[0] ?? ''
  return lead.startsWith(`${name} `) && lead.length <= 40 ? lead : name
}

export function claudeModels(answer: Json, applied: string | undefined): Found {
  const all = rows(answer['models']).filter(row => text(row['value']) !== undefined)
  const own = all.find(row => row['value'] === 'default')
  const models = all.filter(row => row !== own).map(row => ({ id: String(row['value']), label: claudeName(row) }))
  // What a run without a model uses: the person's own setting when there is one, else the row `default`.
  const used = applied ?? text(own?.['resolvedModel'])
  const match = all.find(row => row !== own && used !== undefined && (row['value'] === used || row['resolvedModel'] === used))
  const name = match !== undefined ? claudeName(match) : applied ?? text(own?.['description'])?.split(' · ')[0]
  return { models, ...(name === undefined ? {} : { default_model: name }) }
}

export function codexModels(list: readonly Json[], config: Json, account: Json): Found {
  const label = (row: Json): string => text(row['displayName']) ?? String(row['id'])
  const known = list.filter(row => text(row['id']) !== undefined)
  const wanted = text(object(config['config'])['model'])
  const used = known.find(row => wanted === undefined ? row['isDefault'] === true : row['id'] === wanted || row['model'] === wanted)
  const name = used === undefined ? wanted : label(used)
  return {
    models: known.filter(row => row['hidden'] !== true).map(row => ({ id: String(row['id']), label: label(row) })),
    ...(name === undefined ? {} : { default_model: name }),
    // A login that ended still counts as "Logged in" for `codex login status`; the account is what tells.
    ...(account['requiresOpenaiAuth'] === true && account['account'] === null ? { signedOut: true } : {}),
  }
}

async function askClaude(ask: Ask): Promise<Found> {
  const [answer, settings] = await Promise.all([
    ask(1, { type: 'control_request', request_id: '1', request: { subtype: 'initialize', hooks: null } }),
    // Older versions do not know it; the row `default` then says which model that is.
    ask(2, { type: 'control_request', request_id: '2', request: { subtype: 'get_settings' } }).catch(() => ({})),
  ])
  return { ...claudeModels(answer, text(object(object(settings)['applied'])['model'])), commands: claudeCommands(answer) }
}

async function askCodex(ask: Ask, tell: (message: Json) => void): Promise<Found> {
  await ask(1, { id: 1, method: 'initialize', params: { clientInfo: { name: 'agentry', title: 'Agentry', version: '1' } } })
  tell({ method: 'initialized' })
  const config = ask(2, { id: 2, method: 'config/read', params: { includeLayers: false } }).catch(() => ({}))
  const account = ask(3, { id: 3, method: 'account/read', params: { refreshToken: false } }).catch(() => ({}))
  const list: Json[] = []
  let cursor: string | undefined
  for (let id = 4; id < 14; id += 1) {
    const page = await ask(id, { id, method: 'model/list', params: cursor === undefined ? {} : { cursor } })
    list.push(...rows(page['data']))
    cursor = text(page['nextCursor'])
    if (cursor === undefined) break
  }
  return codexModels(list, await config, await account)
}

/** A stored Codex sign-in for one look: without its refresh token, so the look can never use up the one a run needs. */
function lookOnly(auth: string): string {
  const parsed = object(JSON.parse(auth))
  return JSON.stringify({ ...parsed, tokens: { ...object(parsed['tokens']), refresh_token: '' } })
}

/** @returns the models, in the shape of an agent's Check; never throws. A Codex login that ended still gives Codex's built-in list, with `ok: false`. */
export async function readCliModels(input: CliModelsInput): Promise<AcpCheckResult> {
  const platform = input.platform ?? process.platform
  const timeoutMs = input.timeoutMs ?? 20_000
  const adapter = ADAPTERS.get(input.tool)!
  const failed = (error: string): AcpCheckResult => ({ ok: false, models_state: 'failed', error })
  let folder: string
  try {
    folder = await mkdtemp(join(tmpdir(), 'agentry-models-'))
  } catch {
    return failed('A temporary folder could not be made.')
  }
  let child: ReturnType<AcpSpawn> | undefined
  let timer: NodeJS.Timeout | undefined
  let exited = false
  try {
    const env = hostProcessEnv(platform, input.source ?? process.env)
    const work = join(folder, 'work')
    await mkdir(work)
    if (input.credential !== undefined) {
      const codex = join(folder, 'codex')
      await mkdir(codex, { mode: 0o700 })
      if (input.tool === 'codex') await writeFile(join(codex, 'auth.json'), lookOnly(input.credential), { mode: 0o600 })
      Object.assign(env, { HOME: folder, USERPROFILE: folder, CODEX_HOME: codex }, adapter.env(input.credential))
    }
    const args = input.tool === 'claude-code' ? CLAUDE_ARGS : input.credential === undefined ? CODEX_ARGS.slice(2) : CODEX_ARGS
    const started = child = (input.spawn ?? realAcpSpawn)(input.path, args, { cwd: work, env, platform })
    const waiting = new Map<string, { resolve(value: Json): void; reject(error: Error): void }>()
    let over: Error | undefined
    const end = (error: Error): void => {
      over ??= error
      for (const wait of waiting.values()) wait.reject(over)
      waiting.clear()
    }
    started.once('error', () => { exited = true; end(new Error(`${adapter.name} could not be started.`)) })
    started.once('exit', () => { exited = true })
    started.stdin?.on('error', () => undefined)
    // Read and dropped: it can name an account.
    started.stderr?.on('error', () => undefined).resume()
    const lines = createInterface({ input: started.stdout! })
    lines.on('line', (line) => {
      let frame: Json
      try { frame = object(JSON.parse(line)) } catch { return }
      const control = frame['type'] === 'control_response' ? object(frame['response']) : undefined
      const id = String(control === undefined ? frame['id'] : control['request_id'])
      const wait = waiting.get(id)
      if (wait === undefined || (control === undefined && frame['method'] !== undefined)) return
      waiting.delete(id)
      const refused = control === undefined ? frame['error'] !== undefined : control['subtype'] !== 'success'
      if (refused) wait.reject(new Error(`${adapter.name} did not say which models it offers. A newer version may.`))
      else wait.resolve(object(control === undefined ? frame['result'] : control['response']))
    })
    // After the last line, so an answer just before the end still counts.
    lines.on('close', () => { end(new Error(`${adapter.name} ended before it said which models it offers.`)) })
    timer = setTimeout(() => { end(new TimedOut()) }, timeoutMs)
    const tell = (message: Json): void => { started.stdin?.write(`${JSON.stringify(message)}\n`) }
    const ask: Ask = (id, message) => new Promise((resolve, reject) => {
      if (over !== undefined) { reject(over); return }
      waiting.set(String(id), { resolve, reject })
      tell(message)
    })
    const { models, commands, default_model, signedOut } = input.tool === 'claude-code' ? await askClaude(ask) : await askCodex(ask, tell)
    if (signedOut === true) return { ok: false, models, models_state: 'signedOut', needs_sign_in: true, error: `${adapter.name} needs you to sign in again.` }
    if (models.length === 0) return failed(`${adapter.name} did not say which models it offers. A newer version may.`)
    return { ok: true, models, models_state: 'confirmed', ...(commands === undefined ? {} : { commands }), ...(default_model === undefined ? {} : { default_model }) }
  } catch (error: unknown) {
    if (error instanceof TimedOut) return { ok: false, models_state: 'timedOut', error: `${adapter.name} did not answer within ${String(Math.round(timeoutMs / 1000))} seconds.` }
    return failed(error instanceof Error && error.message.startsWith(adapter.name) ? error.message : `${adapter.name} could not be started.`)
  } finally {
    clearTimeout(timer)
    if (child !== undefined) {
      // Both end by themselves once their input ends; whatever is left of the group is ended with them.
      child.stdin?.end()
      for (let waited = 0; !exited && waited < 1000; waited += 25) await new Promise<void>(resolve => setTimeout(resolve, 25))
      if (platform !== 'win32' || !exited) killGroup(child.pid, platform, () => { child?.kill('SIGKILL') })
    }
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
  }
}

class TimedOut extends Error {}
