/**
 * This computer's screen (desktop app only) runs on DSH's own computer use (`cua_run_code`, loaded by `dsh-web-app`).
 * Agentry adds its controls on top, at call time: the agent's or bot's "This computer's screen" switch, the tray's
 * Stop, and one question per chat (through the approval bridge, so the chat's level and "Always allow" apply). DSH keeps
 * the tool and its guidance visible to every agent: it cannot be hidden per agent (docs/upstream/2026-12-21-cua-per-agent.md).
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval/types'
import type { ExternalApproval } from '../approvals/approval-bridge.ts'

/** DSH's computer-use tools: the program tool, and the raw one of a `cua` preset. */
export const CUA_TOOLS: ReadonlySet<string> = new Set(['cua_run_code', 'cua'])

export const SCREEN_OFF_REASON = 'This computer\'s screen is off for this agent or bot. The person can turn on This computer\'s screen in its settings.'
export const SCREEN_STOPPED_REASON = 'The person stopped bots from using the screen.'

/** How long after an operation the screen counts as in use. */
const BUSY_MS = 5_000

interface Execution { name: string; arguments?: unknown; agent?: unknown }

/** What the tray and the Screen view read: is a bot using the screen, and did the person stop all use. */
export class ScreenActivity {
  stopped = false
  #busyUntil = 0
  #sessionId: string | undefined
  readonly #running = new Set<unknown>()
  #release: ((agent: unknown) => Promise<void>) | undefined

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
    const release = this.#release
    if (release === undefined) return
    await Promise.allSettled([...this.#running].map(agent => release(agent)))
    this.#running.clear()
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
    return host.get?.('cuaAccess') !== undefined || host.get?.('cuaPrograms') !== undefined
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
 * question), and later calls run unasked. DSH's own per-app question still covers each new app.
 */
export function installComputerUseGate(agentCtx: Context, gate: ComputerUseGate): void {
  const scope = agentCtx as unknown as { on?: (event: string, fn: never) => unknown }
  if (typeof scope.on !== 'function') return
  const activity = gate.activity ?? screenActivity
  scope.on('tools/pre-execute', (async (exec: Execution & { signal?: AbortSignal }, next: () => Promise<unknown>): Promise<unknown> => {
    if (!CUA_TOOLS.has(exec.name)) return next()
    if (!gate.screen) return { kind: 'deny' as const, reason: SCREEN_OFF_REASON }
    if (activity.stopped) return { kind: 'deny' as const, reason: SCREEN_STOPPED_REASON }
    if (!allowedChats.has(gate.sessionId)) {
      const answer = gate.approve === undefined
        ? 'rejected'
        : await gate.approve(gate.sessionId, { source: `screen:${gate.sessionId}`, toolName: USE_SCREEN, prompt: USE_SCREEN_PROMPT, input: {}, ...(exec.signal === undefined ? {} : { signal: exec.signal }) })
      if (answer !== 'allowed-once') return { kind: 'deny' as const, reason: SCREEN_REFUSED_REASON }
      allowedChats.add(gate.sessionId)
    }
    activity.begin(exec.agent)
    return next()
  }) as never)
  scope.on('tools/post-execute', (async (exec: Execution, _result: unknown, next: () => Promise<unknown>): Promise<unknown> => {
    if (CUA_TOOLS.has(exec.name)) activity.end(exec.agent)
    return next()
  }) as never)
}
