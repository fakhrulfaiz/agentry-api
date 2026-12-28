/**
 * A generic Agent Client Protocol (ACP) client for coding tools on "This computer". It starts the tool's ACP command in
 * the chat's folder (`acp-agents.ts`: Gemini CLI, OpenCode, ...), speaks JSON-RPC over its stdio with the official SDK
 * (`@agentclientprotocol/sdk`, Apache-2.0), turns `session/update` notifications into `CodingStep`s, answers
 * `session/request_permission` through the caller's `approve` (the chat's approval bridge), cancels with
 * `session/cancel` and ends the whole process group. The process gets the host allow-list environment only.
 *
 * Ideas taken from DSH's `dsh-subagent-acp` (MIT, Copyright (c) DeepSeek) and T3 Code's ACP session runtime (MIT,
 * Copyright (c) 2025 T3 Tools Inc.): stop-reason mapping, initialize then new/load/resume, cancel then process teardown.
 * No code is shared at runtime.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import { client, methods, ndJsonStream, PROTOCOL_VERSION, type ContentBlock, type McpServer, type PermissionOption, type SessionConfigOption, type StopReason, type ToolCallContent, type ToolKind } from '@agentclientprotocol/sdk'
import { hostProcessEnv } from '../local/host-env.ts'
import type { AcpAgent } from './acp-agents.ts'
import type { PlanWindow, RunOutcome, RunUsage } from './adapter.ts'
import { bound, MAX_CLAUDE_STEPS, sizeOf, fitted } from './claude-steps.ts'
import type { CodingStep } from './runs.ts'
import { batchCommandLine, isBatchLauncher } from './windows-cmd.ts'

/** Starts the agent's process; the real one puts it in its own process group. Tests pass a fake. */
export interface AcpSpawn {
  (path: string, args: readonly string[], options: { cwd: string; env: Record<string, string>; platform: NodeJS.Platform }): Pick<ChildProcess, 'stdin' | 'stdout' | 'stderr' | 'kill' | 'once'> & { pid?: number | undefined }
}

/** What the person decides about one permission request of the agent. */
export type AcpDecision = 'allowed' | 'rejected' | 'cancelled'

/** One permission request, as the caller shows it. */
export interface AcpPermissionAsk {
  callId: string
  /** ACP tool kind (`execute`, `edit`, ...). */
  kind: ToolKind | 'other'
  title: string
  rawInput: unknown
  /** Aborted when the run is stopped. */
  signal: AbortSignal
}

/**
 * An MCP server to give the agent for one run (`mcpServers` of `session/new`). `url` is an HTTP server (sent only when the
 * agent advertises `mcpCapabilities.http`), `command` a stdio one. Whatever is in `env` and `headers` is handed to the
 * agent as it is, so the caller must give scoped, short-lived values only (like the Composio relay's tokens), never the
 * API's own secrets.
 */
export type AcpMcpSpec =
  | { name: string; command: string; args?: readonly string[]; env?: Readonly<Record<string, string>> }
  | { name: string; url: string; headers?: Readonly<Record<string, string>> }

export interface AcpRunInput {
  agent: AcpAgent
  /** The program found on the person's PATH. */
  path: string
  /** Used in step ids. */
  runId: string
  task: string
  /** Where the agent runs and its session's folder; the caller has checked it is inside the chat's folder. */
  cwd: string
  /** A model id or name to select when the agent offers a model choice in its session config options; otherwise ignored. */
  model?: string | undefined
  /** The key is billed by use: a model the agent does not have ends the run instead of running on another. */
  strictModel?: boolean | undefined
  /** MCP servers for the agent (the chat's browser); the ones its advertised capabilities cannot use are left out. */
  mcpServers?: readonly AcpMcpSpec[] | undefined
  /** The agent's own session id from an earlier run to continue (`session/resume`, else `session/load`). */
  resume?: string | undefined
  platform: NodeJS.Platform
  /** The API's environment, the source of the allow-list. */
  source: Record<string, string | undefined>
  /** Extra names for the process (git identity); names that look like secrets are refused. */
  extraEnv?: Record<string, string> | undefined
  /** The person's own variables for their own agent (a model key): added after the allow-list, not screened for secret-looking names. Never logged. */
  ownEnv?: Record<string, string> | undefined
  signal: AbortSignal
  sink: { step(step: CodingStep): void; session(id: string): void; usage?(usage: RunUsage): void; plan?(window: PlanWindow): void }
  /** Decides a permission request; absent: every request is rejected. */
  approve?: ((ask: AcpPermissionAsk) => Promise<AcpDecision>) | undefined
  spawn?: AcpSpawn | undefined
  /** How long a cancelled or finished agent gets to end by itself before it is killed (default 3 s). */
  graceMs?: number | undefined
  now?: (() => number) | undefined
}

export interface AcpRunResult {
  outcome: RunOutcome
  exitCode: number | null
  /** The ACP stop reason of the prompt, when it answered. */
  stopReason?: StopReason | undefined
}

/** The real start: its own process group on POSIX (so the agent's children end with it), a `.cmd` launcher through cmd.exe. */
export const realAcpSpawn: AcpSpawn = (path, args, options) => {
  const base = { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'], windowsHide: true }
  if (options.platform === 'win32' && isBatchLauncher(path)) {
    return spawn(options.env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', `"${batchCommandLine(path, args)}"`], { ...base, windowsVerbatimArguments: true })
  }
  return spawn(path, [...args], { ...base, detached: options.platform !== 'win32' })
}

/** End the process and, where there is one, its group. `force` is SIGKILL (a hard stop on Windows). */
function killTree(child: ReturnType<AcpSpawn>, platform: NodeJS.Platform, force: boolean): void {
  const pid = child.pid
  try {
    if (pid !== undefined && platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).once('error', () => undefined)
      return
    }
    if (pid !== undefined && platform !== 'win32') {
      process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM')
      return
    }
    child.kill(force ? 'SIGKILL' : 'SIGTERM')
  } catch {
    try { child.kill(force ? 'SIGKILL' : 'SIGTERM') } catch { /* already gone */ }
  }
}

const text = (value: unknown): string => typeof value === 'string' ? value : ''
const object = (value: unknown): Record<string, unknown> | undefined => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined

/** @returns the text of a content block (other kinds contribute nothing). */
export function blockText(content: ContentBlock | undefined): string {
  return content?.type === 'text' ? content.text : ''
}

/** What a finished tool call shows: its text content, changed files, else its raw output. */
function outputOf(content: readonly ToolCallContent[] | null | undefined, rawOutput: unknown): string {
  const parts: string[] = []
  for (const item of content ?? []) {
    if (item.type === 'content') parts.push(blockText(item.content))
    else if (item.type === 'diff') parts.push(`edited ${item.path}`)
  }
  const joined = parts.filter(part => part !== '').join('\n')
  if (joined !== '') return joined
  if (rawOutput === undefined || rawOutput === null) return ''
  return typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput)
}

/** The name and arguments a tool call shows in the card, in the vocabulary of the other coding tools (`Bash`, `Edit`, ...). */
export function callShape(kind: ToolKind | null | undefined, title: string | null | undefined, rawInput: unknown, locations: ReadonlyArray<{ path: string }> | null | undefined): { name: string; args: Record<string, unknown> } {
  const input = object(rawInput) ?? {}
  const path = locations?.[0]?.path ?? text(input['path']) ?? text(input['filePath']) ?? text(input['file_path'])
  switch (kind) {
    case 'execute': return { name: 'Bash', args: { command: text(input['command']) || (title ?? '') } }
    case 'read': return { name: 'Read', args: { file_path: path } }
    case 'edit': case 'delete': case 'move': return { name: 'Edit', args: { file_path: path, ...(title === null || title === undefined ? {} : { change: title }) } }
    case 'search': return { name: 'Grep', args: { pattern: text(input['pattern']) || text(input['query']) || (title ?? '') } }
    case 'fetch': return { name: 'WebFetch', args: { url: text(input['url']) || (title ?? '') } }
    default: return { name: title ?? 'tool', args: input }
  }
}

/** @returns the specs the agent can use, in the protocol's shape: stdio always, HTTP only when it advertises it. */
export function acpMcpServers(specs: readonly AcpMcpSpec[] | undefined, caps: { http?: boolean | undefined } | null | undefined): McpServer[] {
  const out: McpServer[] = []
  for (const spec of specs ?? []) {
    if ('url' in spec) {
      if (caps?.http === true) out.push({ type: 'http', name: spec.name, url: spec.url, headers: Object.entries(spec.headers ?? {}).map(([name, value]) => ({ name, value })) })
    } else {
      out.push({ name: spec.name, command: spec.command, args: [...(spec.args ?? [])], env: Object.entries(spec.env ?? {}).map(([name, value]) => ({ name, value })) })
    }
  }
  return out
}

/** A model of an agent that offers them beside its options (`models` of `session/new`, chosen with `session/set_model`). */
interface AcpModel { id: string; name: string; current: boolean }

function modelsOf(session: unknown): AcpModel[] {
  const state = object(object(session)?.['models'])
  const rows = Array.isArray(state?.['availableModels']) ? state['availableModels'] as unknown[] : []
  return rows.flatMap((row) => { const id = text(object(row)?.['modelId']); return id === '' ? [] : [{ id, name: text(object(row)?.['name']), current: id === state?.['currentModelId'] }] })
}

/** By id, by name, or by id without the maker in front (`openrouter/x/y`, `openrouter:x/y`). */
function matchModel<T extends { id: string; name: string }>(list: readonly T[], wanted: string): T | undefined {
  const is = (value: string): boolean => value.toLowerCase() === wanted
  return list.find(one => is(one.id)) ?? list.find(one => is(one.name)) ?? list.find(one => is(one.id.replace(/^[a-z0-9-]+[/:]/iu, '')))
}

/** @returns the id and value of the model option to set for `model` (its value id or its name, any case), or `undefined`. */
export function pickModelOption(options: readonly SessionConfigOption[] | null | undefined, model: string): { configId: string; value: string } | undefined {
  const wanted = model.trim().toLowerCase()
  if (wanted === '') return undefined
  for (const option of options ?? []) {
    if (option.type !== 'select' || (option.category !== 'model' && option.id !== 'model')) continue
    const flat = option.options.flatMap(entry => 'options' in entry ? entry.options : [entry])
    const hit = matchModel(flat.map(entry => ({ id: entry.value, name: entry.name, entry })), wanted)?.entry
    if (hit !== undefined) return hit.value === option.currentValue ? undefined : { configId: option.id, value: hit.value }
  }
  return undefined
}

/** Whether the agent's options hold the model (also as the one in use), or it does not say which it has. */
function hasModel(options: readonly SessionConfigOption[] | null | undefined, model: string): boolean {
  const flat = (options ?? []).flatMap(option => option.type === 'select' && (option.category === 'model' || option.id === 'model') ? option.options.flatMap(entry => 'options' in entry ? entry.options : [entry]) : [])
  return flat.length === 0 || matchModel(flat.map(entry => ({ id: entry.value, name: entry.name })), model.trim().toLowerCase()) !== undefined
}

/** @returns whether an error from the agent is the protocol's "authentication required" (code -32000). */
export function isAuthRequired(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === -32000
}

/** @returns the words for a stop reason that is not a clean end, or `undefined` for `end_turn`. */
export function stopDetail(name: string, reason: StopReason): string | undefined {
  switch (reason) {
    case 'end_turn': return undefined
    case 'cancelled': return `${name} was stopped.`
    case 'max_tokens': return `${name} stopped because it ran out of tokens.`
    case 'max_turn_requests': return `${name} stopped because it reached its limit of steps for one task.`
    case 'refusal': return `${name} declined the task.`
    default: return `${name} stopped for an unknown reason.`
  }
}

/** The option to send for a decision: our "allowed" is a single allow, so `allow_once` first. */
export function pickOption(options: readonly PermissionOption[], decision: AcpDecision): { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } {
  const wanted = decision === 'allowed' ? ['allow_once', 'allow_always'] : decision === 'rejected' ? ['reject_once', 'reject_always'] : []
  for (const kind of wanted) {
    const option = options.find(entry => entry.kind === kind)
    if (option !== undefined) return { outcome: 'selected', optionId: option.optionId }
  }
  return { outcome: 'cancelled' }
}

/**
 * Run one task on an ACP agent and return how it ended. Every step goes to `sink` as it happens. Never throws for an
 * agent that cannot start or dies: that is an outcome with a sentence for the person.
 */
export async function runAcp(input: AcpRunInput): Promise<AcpRunResult> {
  const { agent } = input
  const name = agent.name
  const now = input.now ?? ((): number => Math.floor(Date.now() / 1000))
  const grace = input.graceMs ?? 3000
  const env = { ...hostProcessEnv(input.platform, input.source, input.extraEnv ?? {}), ...(input.ownEnv ?? {}) }
  let child: ReturnType<AcpSpawn>
  try {
    child = (input.spawn ?? realAcpSpawn)(input.path, agent.args, { cwd: input.cwd, env, platform: input.platform })
  } catch (error: unknown) {
    return { outcome: { ok: false, answer: '', failure: 'other', detail: `${name} could not be started: ${error instanceof Error ? error.message : 'unknown error'}.` }, exitCode: null }
  }
  let exited = false
  let exitCode: number | null = null
  let spawnError: Error | undefined
  const exit = new Promise<void>((resolve) => {
    child.once('exit', (code: number | null) => { exited = true; exitCode = code; resolve() })
    child.once('error', (error: Error) => { exited = true; spawnError = error; resolve() })
  })
  let tail = ''
  child.stderr?.on('data', (chunk: Buffer | string) => { tail = (tail + chunk.toString()).slice(-4 * 1024) })
  child.stderr?.on('error', () => undefined)
  child.stdin?.on('error', () => undefined)

  const stop = async (): Promise<void> => {
    if (!exited) child.stdin?.end()
    const timer = new Promise<void>(resolve => setTimeout(resolve, grace).unref())
    await Promise.race([exit, timer])
    if (!exited) { killTree(child, input.platform, false); await Promise.race([exit, new Promise<void>(resolve => setTimeout(resolve, grace).unref())]) }
    if (!exited) { killTree(child, input.platform, true); await Promise.race([exit, new Promise<void>(resolve => setTimeout(resolve, grace).unref())]) }
  }

  // Steps: messages gather their chunks and are emitted whole before the next tool call or at the end.
  let counter = 0
  let bytes = 0
  const nextId = (): string => { counter += 1; return `item_${input.runId}_step_${String(counter)}` }
  let message = ''
  let lastAnswer = ''
  const emit = (step: CodingStep): void => {
    if (counter >= MAX_CLAUDE_STEPS) return
    const kept = fitted(step, bytes)
    bytes += sizeOf(kept)
    input.sink.step(kept)
  }
  const flushMessage = (): void => {
    const body = message.trim()
    message = ''
    if (body === '') return
    lastAnswer = body
    emit({ kind: 'message', id: nextId(), text: bound(body), at: now() })
  }
  // A tool call's step is emitted once its details are known: many agents announce a call with an empty input and
  // fill it in with the first update, so the step waits for an update, a permission request, or whatever comes next.
  interface Call { stepId: string; kind: ToolKind | null; title: string | null; locations: ReadonlyArray<{ path: string }> | null; rawInput: unknown; emitted: boolean }
  const calls = new Map<string, Call>()
  const materialize = (call: Call): void => {
    if (call.emitted) return
    call.emitted = true
    const shape = callShape(call.kind, call.title, call.rawInput, call.locations)
    emit({ id: call.stepId, kind: 'tool_call', call_id: call.stepId, name: shape.name, arguments: bound(JSON.stringify(shape.args)), at: now() })
  }
  const materializeAll = (): void => { for (const call of calls.values()) materialize(call) }
  const merge = (call: Call, update: { kind?: ToolKind | null | undefined; title?: string | null | undefined; locations?: ReadonlyArray<{ path: string }> | null | undefined; rawInput?: unknown }): void => {
    if (update.kind !== undefined && update.kind !== null) call.kind = update.kind
    if (update.title !== undefined && update.title !== null) call.title = update.title
    if (update.locations !== undefined && update.locations !== null) call.locations = update.locations
    if (update.rawInput !== undefined && update.rawInput !== null) call.rawInput = update.rawInput
  }
  const finishCall = (call: Call, update: { status?: string | null | undefined; content?: readonly ToolCallContent[] | null | undefined; rawOutput?: unknown }): void => {
    materialize(call)
    const pictures = (update.content ?? []).flatMap(item => item.type === 'content' && item.content.type === 'image' ? [{ media_type: item.content.mimeType, data: item.content.data }] : [])
    emit({ id: nextId(), kind: 'tool_output', call_id: call.stepId, output: bound(outputOf(update.content, update.rawOutput)), failed: update.status === 'failed', at: now(), ...(pictures.length === 0 ? {} : { pictures }) })
  }
  let loading = false
  let sessionId: string | undefined
  const askAbort = new AbortController()

  const app = client({ name: 'agentry' })
    .onNotification(methods.client.session.update, ({ params }) => {
      if (loading) return
      const update = params.update
      switch (update.sessionUpdate) {
        case 'agent_message_chunk':
          materializeAll()
          message += blockText(update.content)
          break
        case 'tool_call': {
          materializeAll()
          flushMessage()
          const call: Call = { stepId: nextId(), kind: update.kind ?? null, title: update.title, locations: update.locations ?? null, rawInput: update.rawInput, emitted: false }
          calls.set(update.toolCallId, call)
          if (update.status === 'completed' || update.status === 'failed') finishCall(call, update)
          break
        }
        case 'tool_call_update': {
          const call = calls.get(update.toolCallId)
          if (call === undefined) break
          merge(call, update)
          if (update.status === 'completed' || update.status === 'failed') finishCall(call, update)
          else if (update.status === 'in_progress') materialize(call)
          break
        }
        case 'plan': {
          materializeAll()
          flushMessage()
          const lines = update.entries.map(entry => `${entry.status === 'completed' ? '[x]' : '[ ]'} ${entry.content}`)
          if (lines.length > 0) emit({ kind: 'message', id: nextId(), text: bound(lines.join('\n')), at: now() })
          break
        }
        default:
          // Thoughts, mode and config changes, commands and usage are not shown.
          break
      }
      return Promise.resolve()
    })
    .onRequest(methods.client.session.requestPermission, async ({ params }) => {
      const known = calls.get(params.toolCall.toolCallId)
      if (known !== undefined) { merge(known, params.toolCall); materialize(known) }
      const ask: AcpPermissionAsk = {
        callId: params.toolCall.toolCallId,
        kind: known?.kind ?? params.toolCall.kind ?? 'other',
        title: known?.title ?? params.toolCall.title ?? 'a tool',
        rawInput: known?.rawInput ?? params.toolCall.rawInput,
        signal: askAbort.signal,
      }
      const decision = input.signal.aborted || input.approve === undefined ? (input.signal.aborted ? 'cancelled' : 'rejected') : await input.approve(ask).catch((): AcpDecision => 'rejected')
      return { outcome: pickOption(params.options, decision) }
    })

  const connection = app.connect(ndJsonStream(Writable.toWeb(child.stdin as Writable) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout as Readable) as ReadableStream<Uint8Array>))
  const remote = connection.agent
  let cancelled = false
  const cancel = (): void => {
    if (cancelled) return
    cancelled = true
    askAbort.abort()
    if (sessionId !== undefined) void remote.notify(methods.agent.session.cancel, { sessionId }).catch(() => undefined)
  }
  const onAbort = (): void => {
    cancel()
    // An agent that ignores the cancel is ended after the grace period.
    setTimeout(() => { if (!exited) killTree(child, input.platform, false) }, grace).unref()
  }
  if (input.signal.aborted) onAbort()
  input.signal.addEventListener('abort', onAbort, { once: true })
  const dropped = new Promise<never>((_, reject) => { void connection.closed.then(() => { reject(new Error('the connection closed')) }) })
  const failed = new Promise<never>((_, reject) => { void exit.then(() => { reject(spawnError ?? new Error('the process ended')) }) })
  dropped.catch(() => undefined)
  failed.catch(() => undefined)

  let note: string | undefined
  try {
    const hello = await Promise.race([remote.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }), failed, dropped])
    const caps = hello.agentCapabilities
    const mcpServers = acpMcpServers(input.mcpServers, agent.takesHttp === true ? { http: true } : caps?.mcpCapabilities)
    let options: readonly SessionConfigOption[] | null | undefined
    let models: AcpModel[] = []
    const open = async (): Promise<string> => {
      if (input.resume !== undefined) {
        try {
          if (caps?.sessionCapabilities?.resume !== undefined && caps.sessionCapabilities.resume !== null) {
            // Some repeat the earlier messages here too.
            loading = true
            try {
              const resumed = await Promise.race([remote.request(methods.agent.session.resume, { sessionId: input.resume, cwd: input.cwd, mcpServers }), failed, dropped])
              options = resumed.configOptions
              models = modelsOf(resumed)
            } finally { loading = false }
            return input.resume
          }
          if (caps?.loadSession === true) {
            loading = true
            try {
              const loaded = await Promise.race([remote.request(methods.agent.session.load, { sessionId: input.resume, cwd: input.cwd, mcpServers }), failed, dropped])
              options = loaded.configOptions
              models = modelsOf(loaded)
            } finally { loading = false }
            return input.resume
          }
        } catch (error: unknown) {
          if (exited) throw error
        }
        note = `${name} could not continue its earlier session, so this one started fresh.`
      }
      const created = await Promise.race([remote.request(methods.agent.session.new, { cwd: input.cwd, mcpServers }), failed, dropped])
      options = created.configOptions
      models = modelsOf(created)
        return created.sessionId
    }
    sessionId = await open()
    input.sink.session(sessionId)
    const modelOption = input.model === undefined ? undefined : pickModelOption(options, input.model)
    if (modelOption !== undefined) {
      // On this computer: a model the agent refuses is not a reason to fail the task: it runs on its own default.
      await Promise.race([remote.request(methods.agent.session.setConfigOption, { sessionId, configId: modelOption.configId, value: modelOption.value }), failed, dropped]).catch((error: unknown) => { if (exited) throw error })
    } else if (input.model !== undefined && models.length > 0) {
      const hit = matchModel(models, input.model.trim().toLowerCase())
      // Its list is a selection; it knows itself whether it has another one.
      if (hit?.current !== true) {
        await Promise.race([remote.request('session/set_model', { sessionId, modelId: hit?.id ?? input.model }), failed, dropped]).catch((error: unknown) => { if (exited || input.strictModel === true) throw error })
        // Hermes starts anew with the other model, without the servers it was given: opening the session once more brings them back.
        if (mcpServers.length > 0 && caps?.sessionCapabilities?.resume !== undefined && caps.sessionCapabilities.resume !== null) {
          loading = true
          try { await Promise.race([remote.request(methods.agent.session.resume, { sessionId, cwd: input.cwd, mcpServers }), failed, dropped]) } finally { loading = false }
        }
      }
    } else if (input.model !== undefined && input.strictModel === true && !hasModel(options, input.model)) {
      return { outcome: { ok: false, answer: '', failure: 'other', detail: `${name} has no model "${input.model}" for this key.` }, exitCode: await finish() }
    }
    if (cancelled) throw new Error('cancelled before the prompt')
    const done = await Promise.race([remote.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: input.task }] }), failed, dropped])
    materializeAll()
    flushMessage()
    const detail = stopDetail(name, done.stopReason)
    const answer = lastAnswer
    if (done.stopReason === 'end_turn') return { outcome: { ok: true, answer, ...(note === undefined ? {} : { detail: note }) }, exitCode: await finish(), stopReason: done.stopReason }
    return { outcome: { ok: false, answer, failure: 'other', detail: detail ?? `${name} did not finish.` }, exitCode: await finish(), stopReason: done.stopReason }
  } catch (error: unknown) {
    materializeAll()
    flushMessage()
    if (cancelled || input.signal.aborted) return { outcome: { ok: false, answer: lastAnswer, failure: 'other', detail: `${name} was stopped.` }, exitCode: await finish(), stopReason: 'cancelled' }
    await Promise.race([exit, new Promise<void>(resolve => setTimeout(resolve, 500).unref())])
    const why = isAuthRequired(error) ? `${name} needs you to sign in: run \`${agent.command}\` in a terminal.` : spawnError !== undefined
      ? (spawnError as NodeJS.ErrnoException).code === 'ENOENT' ? `${name} is not installed on this computer (${agent.command} was not found).` : `${name} could not be started: ${spawnError.message}.`
      : exited ? `${name} stopped unexpectedly${exitCode === null ? '' : ` (exit code ${String(exitCode)})`}.${lastLine(tail)}`
        : `${name} could not be reached over ACP: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'}.`
    return { outcome: { ok: false, answer: lastAnswer, failure: isAuthRequired(error) ? 'signed_out' : 'other', detail: why }, exitCode: await finish() }
  }

  /** End the connection and the process (and its group); @returns the exit code. */
  async function finish(): Promise<number | null> {
    input.signal.removeEventListener('abort', onAbort)
    askAbort.abort()
    connection.close()
    await stop()
    // Whatever the agent left in its group goes with it.
    killTree(child, input.platform, true)
    return exitCode
  }
}

/** The last non-empty line of the agent's stderr, bounded, as " <line>" (empty when there is none). */
function lastLine(tail: string): string {
  const line = tail.trim().split('\n').at(-1)?.trim() ?? ''
  return line === '' ? '' : ` ${line.slice(0, 200)}`
}
