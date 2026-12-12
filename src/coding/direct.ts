/**
 * Work the user sends straight to a coding tool, without a model turn: the run starts under the chat's live agent
 * (`delivery: 'caller'`, so nothing is told to the model now) and is stored with `unreported: true`, so the model
 * hears the result with the user's next message (`notes.ts`). Stopping any delegation of a chat lives here too.
 * Generic: no bot modules; a bot room calls `startDirect`, never the reverse.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { OwnerId } from '../auth/authenticator.ts'
import { subagentsOf } from '../mount-delegate-tools.ts'
import { codingProviderName } from '../sandbox/presets.ts'
import type { SessionIndexRow, Store } from '../store/store.ts'
import { ADAPTERS, type CodingToolId } from './adapter.ts'
import { codingHost } from './host.ts'
import { CodingError, release, reserve, SandboxBusyError } from './run.ts'
import type { ExternalRun } from './runs.ts'

/** A direct run that cannot start; `code` and `message` are safe to show. */
export class DirectError extends Error {
  override name = 'DirectError'
  constructor(readonly status: 404 | 409 | 502, readonly code: string, message: string) {
    super(message)
  }
}

/** What the gateway lends the direct run. */
export interface DirectDeps {
  /** The root context, whose `subagents` service starts the run. */
  ctx: Context
  store: () => Store
  /** Resume the session the way other input does (no turn). */
  ensureLive(row: SessionIndexRow): Promise<void>
  /** The session's live agent, once it is live. */
  liveAgent(sessionId: string): unknown
  /** The Agentry Sandbox the session runs in; `undefined` for a chat on the server. */
  sandboxIdOf(owner: OwnerId, sessionId: string): Promise<string | undefined>
}

/** Runs started here that have not ended, so a caller (a bot room) can wait for the end. */
const RUNNING = new Map<string, Promise<unknown>>()

/**
 * Wait for a run started by {@link startDirect} to end.
 * @returns when it has ended (at once for an unknown or finished run).
 */
export async function untilDirectEnds(runId: string): Promise<void> {
  await RUNNING.get(runId)?.catch(() => undefined)
}

export interface DirectInput {
  owner: OwnerId
  sessionId: string
  to: CodingToolId
  task: string
  /** Start a new session of the tool instead of continuing its last run in this chat. */
  newSession: boolean
  /** Continue this run (of the same tool, in this chat) instead of "the last run in this chat"; a missing run starts a new session. */
  continueRunId?: string | undefined
  /** The whole task, for when the tool's session to continue is gone: `task` may be only a follow-up to it. */
  freshTask?: string | undefined
}

/**
 * Start a coding run for the user.
 * @returns the run as stored just after it started (status `running`).
 * @throws DirectError: 404 `coding_tool_unavailable` or `session_not_found`; 409 `needs_sandbox`, `not_signed_in`, `sandbox_busy`; 502 `coding_start_failed`.
 */
export async function startDirect(deps: DirectDeps, input: DirectInput): Promise<ExternalRun> {
  const host = codingHost()
  const adapter = ADAPTERS.get(input.to)
  if (host === undefined || adapter === undefined || !host.tools.includes(input.to)) throw new DirectError(404, 'coding_tool_unavailable', `${input.to} is not available on this server.`)
  const store = deps.store()
  const row = await store.sessions.get(input.sessionId, input.owner)
  if (row === undefined) throw new DirectError(404, 'session_not_found', `Session "${input.sessionId}" not found`)
  const sandboxId = await deps.sandboxIdOf(input.owner, input.sessionId)
  if (sandboxId === undefined) throw new DirectError(409, 'needs_sandbox', `${adapter.name} runs in a sandbox. This chat has none.`)
  if (!(await host.signedIn(input.owner)).includes(input.to)) throw new DirectError(409, 'not_signed_in', `${adapter.name} is not signed in. Sign in under Plugins, then Connect agents.`)
  const root = host.rootSession(input.sessionId)
  const runs = input.newSession ? [] : (await store.externalRuns.list(input.owner, root)).filter(run => run.provider === input.to)
  const last = input.continueRunId === undefined ? runs.at(-1) : runs.find(run => run.id === input.continueRunId)
  const model = await host.defaultModel(input.owner, input.to)
  // Take the sandbox first: a busy sandbox must not wake the session for nothing.
  try {
    reserve(sandboxId, { tool: input.to, ...(model === undefined ? {} : { model }), ...(last === undefined ? {} : { continueRun: last }), ...(input.freshTask === undefined ? {} : { freshTask: input.freshTask }), unreported: true })
  } catch (error: unknown) {
    if (error instanceof SandboxBusyError) throw new DirectError(409, 'sandbox_busy', error.message)
    throw error
  }
  try {
    await deps.ensureLive(row)
    const agent = deps.liveAgent(input.sessionId)
    if (agent === undefined) throw new DirectError(404, 'session_not_found', `Session "${input.sessionId}" is not running`)
    const activation = await subagentsOf(deps.ctx).startActivation({
      provider: codingProviderName(sandboxId),
      label: adapter.name,
      // No depth or options: the provider takes tool, model and continuation from the reservation.
      request: { parent: agent, prompt: [{ type: 'text', text: input.task }] },
      signal: new AbortController().signal,
      delivery: 'caller',
    })
    if (activation.result !== undefined) {
      const result = activation.result.then(() => undefined, () => undefined)
      RUNNING.set(activation.childId, result)
      void result.then(() => { RUNNING.delete(activation.childId) })
    }
    const run = await host.findRun(input.owner, root, activation.childId)
    if (run === undefined) throw new DirectError(502, 'coding_start_failed', `${adapter.name} started but its run was not recorded.`)
    return run
  } catch (error: unknown) {
    // Frees the reservation only while the provider has not taken it; a run in progress frees itself.
    release(sandboxId)
    if (error instanceof DirectError) throw error
    if (error instanceof CodingError) throw new DirectError(502, 'coding_start_failed', error.message)
    throw error
  }
}

/**
 * Stop a coding run of a chat, as the Stop button does, without waiting for it to close.
 * @returns whether the run could be interrupted (false when the chat is not live or the run is already over).
 */
export function stopDirect(deps: DirectDeps, sessionId: string, runId: string): boolean {
  const agent = deps.liveAgent(sessionId)
  if (agent === undefined) return false
  try {
    subagentsOf(deps.ctx).interrupt(runId, { kind: 'ancestor', agent })
    return true
  } catch {
    return false
  }
}
