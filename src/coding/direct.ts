/**
 * Work the user sends straight to a coding tool, without a model turn: the run starts under the chat's live agent
 * (`delivery: 'caller'`, so nothing is told to the model now) and is stored with `unreported: true`, so the model
 * hears the result with the user's next message (`notes.ts`). Stopping any delegation of a chat lives here too.
 * Generic: no bot modules; a bot room calls `startDirect`, never the reverse.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { OwnerId } from '../auth/authenticator.ts'
import { DelegationLedger } from '../delegation/ledger.ts'
import { DelegationRefusal } from '../delegation/targets.ts'
import { subagentsOf } from '../mount-delegate-tools.ts'
import { codingProviderName } from '../sandbox/presets.ts'
import type { SessionIndexRow, Store } from '../store/store.ts'
import { acpAgent, isCustomToolId } from './acp-agents.ts'
import type { CodingToolId } from './adapter.ts'
import { sandboxAdapter } from './acp-sandbox.ts'
import { codingHost } from './host.ts'
import { hostCodingTargets, type ChatBrowser, type HostTool, type HostCodingTargetsInput } from './host-target.ts'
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
  /** "This computer": the folder a chat without a sandbox works in, and the tools installed there. Absent: such a chat cannot run a coding tool. */
  host?: {
    chatOf(owner: OwnerId, row: SessionIndexRow): Promise<{ workspace: string; browser?: () => Promise<ChatBrowser | undefined>; screen?: boolean; bridge?: HostCodingTargetsInput['bridge'] } | undefined>
    tools(owner: OwnerId): Promise<readonly HostTool[]>
    /** Starts an ACP agent's process (tests). */
    acpSpawn?: Parameters<typeof hostCodingTargets>[0]['acpSpawn']
    spawn?: Parameters<typeof hostCodingTargets>[0]['spawn']
    source?: Record<string, string | undefined>
  }
}

/** Runs started here that have not ended, so a caller (a bot room) can wait for the end. */
const RUNNING = new Map<string, Promise<unknown>>()

/** Stops of runs on "This computer" (they are not in the subagent service, so `interrupt` cannot reach them). */
const HOST_STOPS = new Map<string, () => Promise<void>>()

/**
 * Stop a direct run that runs on "This computer".
 * @returns whether this was such a run and it was still going (false: not one of these).
 */
export function stopHostRun(runId: string): boolean {
  const stop = HOST_STOPS.get(runId)
  if (stop === undefined) return false
  void stop().catch(() => undefined)
  return true
}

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
  /** The model to run with, instead of the tool's saved default (a brain's choice). */
  model?: string | undefined
  /** The tool is the chat's brain: the run is the reply itself, not work handed over. */
  brain?: boolean | undefined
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
  const adapter = sandboxAdapter(input.to)
  const own = host === undefined || !isCustomToolId(input.to) ? undefined : (await host.customAgents?.(input.owner))?.find(agent => agent.id === input.to)
  const acp = own ?? acpAgent(input.to)
  const name = adapter?.name ?? acp?.name ?? input.to
  if (host === undefined || (adapter === undefined && acp === undefined) || (own === undefined && !host.tools.includes(input.to))) throw new DirectError(404, 'coding_tool_unavailable', `${input.to} is not available on this server.`)
  const store = deps.store()
  const row = await store.sessions.get(input.sessionId, input.owner)
  if (row === undefined) throw new DirectError(404, 'session_not_found', `Session "${input.sessionId}" not found`)
  const sandboxId = await deps.sandboxIdOf(input.owner, input.sessionId)
  if (sandboxId === undefined) {
    const chat = await deps.host?.chatOf(input.owner, row)
    if (chat === undefined) throw new DirectError(409, 'needs_sandbox', `${name} runs in a sandbox or in a folder on This computer. This chat has neither.`)
    return startOnHost(deps, input, row, chat, name)
  }
  if (adapter === undefined) throw new DirectError(409, 'needs_sandbox', `${name} runs on This computer only.`)
  if (!(await host.signedIn(input.owner)).includes(input.to)) throw new DirectError(409, 'not_signed_in', `${name} is not signed in. Sign in under Plugins, then Connect agents.`)
  const root = host.rootSession(input.sessionId)
  const runs = input.newSession ? [] : (await store.externalRuns.list(input.owner, root)).filter(run => run.provider === input.to)
  const last = input.continueRunId === undefined ? runs.at(-1) : runs.find(run => run.id === input.continueRunId)
  const model = input.model ?? await host.defaultModel(input.owner, input.to)
  // Take the sandbox first: a busy sandbox must not wake the session for nothing.
  try {
    reserve(sandboxId, { tool: input.to, ...(model === undefined ? {} : { model }), ...(last === undefined ? {} : { continueRun: last }), ...(input.freshTask === undefined ? {} : { freshTask: input.freshTask }), unreported: true, ...(input.brain === true ? { brain: true } : {}) })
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
      label: adapter!.name,
      // No depth or options: the provider takes tool, model and continuation from the reservation.
      parent: agent as Agent,
      prompt: [{ type: 'text', text: input.task }],
      signal: new AbortController().signal,
      delivery: 'caller',
    })
    if (activation.result !== undefined) {
      const result = activation.result.then(() => undefined, () => undefined)
      RUNNING.set(activation.childId, result)
      void result.then(() => { RUNNING.delete(activation.childId) })
    }
    const run = await host.findRun(input.owner, root, activation.childId)
    if (run === undefined) throw new DirectError(502, 'coding_start_failed', `${adapter!.name} started but its run was not recorded.`)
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
 * The same direct run on "This computer": through the host runner, in the chat's folder, under the folder rules of
 * delegation (`host-target.ts`), signed in as the person is, with no model turn. One run per folder.
 */
async function startOnHost(deps: DirectDeps, input: DirectInput, row: SessionIndexRow, chat: { workspace: string; browser?: () => Promise<ChatBrowser | undefined>; screen?: boolean; bridge?: HostCodingTargetsInput['bridge'] }, name: string): Promise<ExternalRun> {
  const host = codingHost()!
  const tools = (await deps.host!.tools(input.owner)).filter(tool => tool.tool === input.to)
  const found = tools[0]
  if (found?.path === undefined) throw new DirectError(409, 'not_installed', `${name} is not installed on this computer.`)
  if (!found.signedIn) throw new DirectError(409, 'not_signed_in', `${name} is installed on this computer but not signed in. Sign in to it in a terminal.`)
  const store = deps.store()
  const root = host.rootSession(input.sessionId)
  const runs = input.newSession ? [] : (await store.externalRuns.list(input.owner, root)).filter(run => run.provider === input.to)
  const last = input.continueRunId === undefined ? runs.at(-1) : runs.find(run => run.id === input.continueRunId)
  const model = input.model ?? await host.defaultModel(input.owner, input.to)
  // Questions show on the live chat; one that cannot be opened (no model, for one) still runs, without asking.
  const canAsk = await deps.ensureLive(row).then(() => true, () => false)
  let finished: (() => void) | undefined
  const ledger = new DelegationLedger({
    opened: (id) => { RUNNING.set(id, new Promise<void>((resolve) => { finished = resolve })) },
    closed: (id) => { finished?.(); RUNNING.delete(id) },
  })
  const target = hostCodingTargets({
    owner: input.owner, workspace: chat.workspace, browser: chat.browser, screen: chat.screen, canAsk, ...(input.brain === true ? { brain: true, bridge: chat.bridge } : {}), delegation: undefined, tools, wait: false, direct: true, ledger,
    agentCtx: deps.ctx, ...(deps.host?.source === undefined ? {} : { source: deps.host.source }),
    ...(deps.host?.acpSpawn === undefined ? {} : { acpSpawn: deps.host.acpSpawn }), ...(deps.host?.spawn === undefined ? {} : { spawn: deps.host.spawn }),
  })[0]
  if (target === undefined) throw new DirectError(404, 'coding_tool_unavailable', `${input.to} is not available on this server.`)
  // A tool with no session to resume gets the whole task.
  const task = last !== undefined && last.transcript_id === undefined && input.freshTask !== undefined ? input.freshTask : input.task
  try {
    const started = await target.start({ task, ...(last === undefined ? {} : { continueId: last.id }), ...(model === undefined ? {} : { model }), exec: { agent: { session: { id: row.id } }, signal: new AbortController().signal } as never })
    const stop = ledger.get(started.id)?.stop
    if (stop !== undefined) {
      HOST_STOPS.set(started.id, stop)
      void RUNNING.get(started.id)?.then(() => { HOST_STOPS.delete(started.id) }, () => { HOST_STOPS.delete(started.id) })
    }
    // The run is saved a moment after it starts.
    for (let tries = 0; tries < 20; tries += 1) {
      const run = await host.findRun(input.owner, root, started.id)
      if (run !== undefined) return run
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw new DirectError(502, 'coding_start_failed', `${name} started but its run was not recorded.`)
  } catch (error: unknown) {
    if (error instanceof DirectError) throw error
    if (error instanceof DelegationRefusal) throw new DirectError(409, 'folder_busy', error.message)
    throw error
  }
}

/**
 * Stop a coding run of a chat, as the Stop button does, without waiting for it to close.
 * @returns whether the run could be interrupted (false when the chat is not live or the run is already over).
 */
export function stopDirect(deps: DirectDeps, sessionId: string, runId: string): boolean {
  if (stopHostRun(runId)) return true
  const agent = deps.liveAgent(sessionId)
  if (agent === undefined) return false
  try {
    subagentsOf(deps.ctx).interrupt(runId as SessionId, { kind: 'ancestor', agent: agent as Agent })
    return true
  } catch {
    return false
  }
}
