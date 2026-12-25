/**
 * This computer's screen (desktop app only) runs on DSH's own computer use: `cua_run_code` on Windows and macOS (loaded by
 * `dsh-web-app`), the `mcp__cua-driver-mcp__*` tools of DSH's cua-driver adapter on Linux (`profiles/local.patch.yml`).
 * Agentry adds its controls on top, at call time: the agent's or bot's "This computer's screen" switch, the tray's
 * Stop, and one question per chat (through the approval bridge, so the chat's level and "Always allow" apply). DSH keeps
 * the tool and its guidance visible to every agent: it cannot be hidden per agent (docs/upstream/2026-12-21-cua-per-agent.md).
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval/types'
import type { ExternalApproval } from '../approvals/approval-bridge.ts'
import { ownDisplay } from './own-display.ts'
import { personQuiet } from './person-quiet.ts'

/** DSH's computer-use tools: the program tool, and the raw one of a `cua` preset. */
export const CUA_TOOLS: ReadonlySet<string> = new Set(['cua_run_code', 'cua'])

/** The tools of DSH's cua-driver adapter (Linux) come under this MCP namespace. */
export const CUA_DRIVER_PREFIX = 'mcp__cua-driver-mcp__'

/** Whether a tool is one of the computer-use tools the gate covers. */
export const isScreenTool = (name: string): boolean => CUA_TOOLS.has(name) || name.startsWith(CUA_DRIVER_PREFIX)

export const SCREEN_OFF_REASON = 'This computer\'s screen is off for this agent or bot. The person can turn on This computer\'s screen in its settings.'
export const SCREEN_STOPPED_REASON = 'The person stopped bots from using the screen.'

/** How long after an operation the screen counts as in use. */
const BUSY_MS = 5_000

/** How many steps the Screen view lists. */
const STEP_LIMIT = 50

/** One screen step: what it is for, how it went, when it started. */
export interface ScreenStep { id: number; label: string; status: 'running' | 'done' | 'failed'; at: number }

/** The words for a step: the description its caller wrote, else the tool's own name. Never its code or input. */
export function stepLabel(name: string, args: unknown): string {
  let value = args
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { value = undefined }
  }
  const description = (value as { description?: unknown } | null | undefined)?.description
  const words = typeof description === 'string' ? description.trim() : ''
  return (words === '' ? name.slice(name.lastIndexOf('__') < 0 ? 0 : name.lastIndexOf('__') + 2) : words).slice(0, 200)
}

interface Execution { name: string; arguments?: unknown; agent?: unknown }

/** What the tray and the Screen view read: is a bot using the screen, and did the person stop all use. */
export class ScreenActivity {
  stopped = false
  #busyUntil = 0
  #sessionId: string | undefined
  readonly #running = new Set<unknown>()
  #release: ((agent: unknown) => Promise<void>) | undefined
  readonly #closers = new Set<() => void>()

  #steps: ScreenStep[] = []
  #stepCount = 0

  /** A step started; call the result when it ends. */
  step(label: string, now = Date.now()): (failed: boolean) => void {
    const step: ScreenStep = { id: ++this.#stepCount, label, status: 'running', at: now }
    this.#steps = [step, ...this.#steps].slice(0, STEP_LIMIT)
    return failed => { step.status = failed ? 'failed' : 'done' }
  }

  /** Newest first. */
  steps(): readonly ScreenStep[] { return this.#steps }

  /** An operation was submitted for this chat. */
  touch(sessionId: string, now = Date.now()): void {
    this.#busyUntil = now + BUSY_MS
    this.#sessionId = sessionId
  }

  busy(now = Date.now()): boolean { return now < this.#busyUntil }

  sessionId(now = Date.now()): string | null { return this.busy(now) ? this.#sessionId ?? null : null }

  /** Stop (or allow again) all screen use; stopping also ends programs that are running. */
  async setStopped(stopped: boolean): Promise<void> {
    this.stopped = stopped
    if (!stopped) return
    this.#busyUntil = 0
    for (const close of [...this.#closers]) close()
    ownDisplay.stop()
    const release = this.#release
    if (release === undefined) return
    await Promise.allSettled([...this.#running].map(agent => release(agent)))
    this.#running.clear()
  }

  /** Something that ends when the person stops all screen use (a brain's screen server); call the result to forget it. */
  track(close: () => void): () => void {
    this.#closers.add(close)
    return () => { this.#closers.delete(close) }
  }

  begin(agent: unknown): void { if (agent !== undefined) this.#running.add(agent) }
  end(agent: unknown): void { this.#running.delete(agent) }

  /** Watch DSH's computer-use events on the host context, and keep the way to end running programs. */
  watch(ctx: Context): void {
    const host = ctx as unknown as { on?: (event: string, fn: (event: { sessionId?: unknown }) => void) => unknown; get?: (name: string) => unknown }
    host.on?.('cua/operation-submit', event => { if (event.sessionId !== undefined) this.touch(String(event.sessionId)) })
    this.#release = async agent => {
      const programs = host.get?.('cuaPrograms') as { release?(agent: unknown): Promise<void> } | undefined
      await programs?.release?.(agent)
    }
  }

  /** Whether a computer-use provider is mounted in this host. */
  available(ctx: Context): boolean {
    const host = ctx as unknown as { get?: (name: string) => unknown }
    return host.get?.('cuaAccess') !== undefined || host.get?.('cuaPrograms') !== undefined || host.get?.('computerUse') !== undefined
  }
}

/** The one activity of this API process. */
export const screenActivity = new ScreenActivity()

/** The tool name of the one question in a chat (levels and "Always allow" know it as `tool:use_screen`). */
export const USE_SCREEN = 'use_screen'
const USE_SCREEN_PROMPT = 'Use your screen in this chat: see your windows, and click and type in your apps'
export const SCREEN_REFUSED_REASON = 'The person did not let you use their screen. Do not try again; say what you could not do.'

/** Chats where the person said yes, since this API started (a restart asks again). */
const allowedChats = new Set<string>()

/** For tests. */
export function forgetScreenAnswers(): void { allowedChats.clear() }

/**
 * The question of a chat's first screen use, asked once (Full access and "Always allow" skip it). Used by the chat's own
 * computer-use calls and by its agent brain's relay, so one answer covers both.
 * @returns why the screen may not be used, or `undefined` when it may.
 */
export async function askToUseScreen(input: {
  sessionId: string
  approve: ComputerUseGate['approve']
  runId?: string | undefined
  signal?: AbortSignal | undefined
}): Promise<string | undefined> {
  if (allowedChats.has(input.sessionId)) return undefined
  const answer = input.approve === undefined
    ? 'rejected'
    : await input.approve(input.sessionId, {
      source: `screen:${input.runId ?? input.sessionId}`, ...(input.runId === undefined ? {} : { runId: input.runId }),
      toolName: USE_SCREEN, prompt: USE_SCREEN_PROMPT, input: {}, ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
  if (answer !== 'allowed-once') return SCREEN_REFUSED_REASON
  allowedChats.add(input.sessionId)
  return undefined
}

export interface ComputerUseGate {
  /** The agent's or bot's "This computer's screen" switch. */
  screen: boolean
  /** The chat the question shows in. */
  sessionId: string
  /** The approval bridge (`codingHost().approve`): applies the chat's level and "Always allow" before it asks. */
  approve: ((sessionId: string, request: ExternalApproval) => Promise<ApprovalOutcome>) | undefined
  activity?: ScreenActivity
}

/**
 * Put Agentry's rules in front of DSH's computer use for one chat: refuse with the switch off or after Stop; otherwise
 * the first call in the chat asks once whether the screen may be used (Full access and "Always allow" skip the
 * question), and later calls run unasked. DSH's own per-app question still covers each new app. The cua-driver adapter's
 * tools (Linux) have no app question of their own, so this one is all there is.
 */
export function installComputerUseGate(agentCtx: Context, gate: ComputerUseGate): void {
  const scope = agentCtx as unknown as { on?: (event: string, fn: never) => unknown }
  if (typeof scope.on !== 'function') return
  const activity = gate.activity ?? screenActivity
  scope.on('tools/pre-execute', (async (exec: Execution & { signal?: AbortSignal }, next: () => Promise<unknown>): Promise<unknown> => {
    if (!isScreenTool(exec.name)) return next()
    if (!gate.screen) return { kind: 'deny' as const, reason: SCREEN_OFF_REASON }
    if (activity.stopped) return { kind: 'deny' as const, reason: SCREEN_STOPPED_REASON }
    const refused = await askToUseScreen({ sessionId: gate.sessionId, approve: gate.approve, signal: exec.signal })
    if (refused !== undefined) return { kind: 'deny' as const, reason: refused }
    const busy = await personQuiet.before(exec.arguments, exec.signal)
    if (busy !== undefined) return { kind: 'deny' as const, reason: busy }
    activity.touch(gate.sessionId)
    activity.begin(exec.agent)
    return next()
  }) as never)
  scope.on('tools/execute', (async (exec: Execution, next: () => Promise<unknown>): Promise<unknown> => {
    if (!isScreenTool(exec.name)) return next()
    const ended = activity.step(stepLabel(exec.name, exec.arguments))
    let failed = true
    try {
      const result = await ownDisplay.during(exec.name, next)
      failed = (result as { isError?: boolean } | undefined)?.isError === true
      return result
    } finally {
      personQuiet.after(exec.arguments)
      ended(failed)
    }
  }) as never)
  scope.on('tools/post-execute', (async (exec: Execution, _result: unknown, next: () => Promise<unknown>): Promise<unknown> => {
    if (isScreenTool(exec.name)) activity.end(exec.agent)
    return next()
  }) as never)
}
