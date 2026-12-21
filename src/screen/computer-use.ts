/**
 * This computer's screen (desktop app only) runs on DSH's own computer use (`cua_run_code`, loaded by `dsh-web-app`).
 * Agentry adds its controls on top, at call time: the agent's or bot's "This computer's screen" switch, the tray's
 * Stop, and the chat's approval level (an `ask` decision goes through the approval bridge like any tool). DSH keeps
 * the tool and its guidance visible to every agent: it cannot be hidden per agent (docs/upstream/2026-12-21-cua-per-agent.md).
 */
import type { Context } from '@deepseek-ai/cordis'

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

/** The program a call would run, shortened for the approval card. */
export function programExcerpt(args: unknown, max = 240): string {
  const record = typeof args === 'object' && args !== null ? args as Record<string, unknown> : {}
  const code = Object.values(record).filter((value): value is string => typeof value === 'string').sort((a, b) => b.length - a.length)[0] ?? ''
  const plain = code.replace(/\s+/gu, ' ').trim()
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain
}

export interface ComputerUseGate {
  /** The agent's or bot's "This computer's screen" switch. */
  screen: boolean
  activity?: ScreenActivity
}

/**
 * Put Agentry's rules in front of DSH's computer use for one chat: refuse with the switch off or after Stop, otherwise
 * ask (the approval bridge then lets the chat's level and "Always allow" decide whether the person is asked).
 */
export function installComputerUseGate(agentCtx: Context, gate: ComputerUseGate): void {
  const scope = agentCtx as unknown as { on?: (event: string, fn: never) => unknown }
  if (typeof scope.on !== 'function') return
  const activity = gate.activity ?? screenActivity
  scope.on('tools/pre-execute', (async (exec: Execution, next: () => Promise<unknown>): Promise<unknown> => {
    if (!CUA_TOOLS.has(exec.name)) return next()
    if (!gate.screen) return { kind: 'deny' as const, reason: SCREEN_OFF_REASON }
    if (activity.stopped) return { kind: 'deny' as const, reason: SCREEN_STOPPED_REASON }
    const program = programExcerpt(exec.arguments)
    const text = program === '' ? 'Use your screen: run a step in your apps' : `Use your screen: run a step in your apps. ${program}`
    activity.begin(exec.agent)
    return { kind: 'ask' as const, reason: text, displayReason: { en: text } }
  }) as never)
  scope.on('tools/post-execute', (async (exec: Execution, _result: unknown, next: () => Promise<unknown>): Promise<unknown> => {
    if (CUA_TOOLS.has(exec.name)) activity.end(exec.agent)
    return next()
  }) as never)
}
