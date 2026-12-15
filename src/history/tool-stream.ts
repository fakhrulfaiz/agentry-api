/**
 * Forwards the partial arguments of `show_app` calls while the model writes them, so a page can be watched being built.
 * Live only: the deltas are not Session facts, so they carry no SSE id and are never replayed.
 */
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { SHOW_APP_TOOL } from '../mount-show-app.ts'

/** A piece of the raw JSON argument text of one call; `offset` is the string length sent before it. */
export interface ToolCallDelta {
  type: 'agent.session.tool_call.delta'
  session_id: string
  call_id: string
  name: typeof SHOW_APP_TOOL
  offset: number
  delta: string
}

/** One streamed `show_app` call: what was sent and what is waiting to be. */
interface Call { sent: number; pending: string }

/** The calls of one session's running model attempt. */
interface Attempt {
  attemptId: string
  calls: Map<string, Call>
  timer?: ReturnType<typeof setTimeout> | undefined
}

/** Batches `show_app` argument deltas per session, sending at most one event per call every `delayMs`. */
export class ToolCallStreamer {
  readonly #attempts = new Map<string, Attempt>()

  constructor(
    private readonly emit: (sessionId: string, event: ToolCallDelta) => void,
    private readonly delayMs = 100,
  ) {}

  /** Take one assistant stream frame of a session. */
  accept(sessionId: string, frame: AssistantStreamFrame): void {
    let attempt = this.#attempts.get(sessionId)
    // A new attempt (a retry, the next step) sends what the last one left and forgets it.
    if (attempt !== undefined && attempt.attemptId !== frame.attemptId) {
      this.#finish(sessionId, attempt)
      attempt = undefined
    }
    if (frame.type === 'end') {
      if (attempt !== undefined) this.#finish(sessionId, attempt)
      return
    }
    if (frame.type !== 'chunk' || frame.chunk.type !== 'tool-call-delta') return
    const { id, name, argumentsDelta } = frame.chunk
    let call = attempt?.calls.get(id)
    if (call === undefined) {
      // Adapters name a call on its first chunk only; calls of other tools are never remembered.
      if (name !== SHOW_APP_TOOL) return
      if (attempt === undefined) {
        attempt = { attemptId: frame.attemptId, calls: new Map() }
        this.#attempts.set(sessionId, attempt)
      }
      call = { sent: 0, pending: '' }
      attempt.calls.set(id, call)
    }
    if (argumentsDelta === '') return
    call.pending += argumentsDelta
    attempt!.timer ??= setTimeout(() => { this.#flush(sessionId, attempt!) }, this.delayMs)
  }

  /** Stop the timers and drop what is waiting. */
  dispose(): void {
    for (const attempt of this.#attempts.values()) clearTimeout(attempt.timer)
    this.#attempts.clear()
  }

  #flush(sessionId: string, attempt: Attempt): void {
    clearTimeout(attempt.timer)
    attempt.timer = undefined
    for (const [callId, call] of attempt.calls) {
      if (call.pending === '') continue
      const delta = call.pending
      const offset = call.sent
      call.pending = ''
      call.sent += delta.length
      this.emit(sessionId, { type: 'agent.session.tool_call.delta', session_id: sessionId, call_id: callId, name: SHOW_APP_TOOL, offset, delta })
    }
  }

  #finish(sessionId: string, attempt: Attempt): void {
    this.#flush(sessionId, attempt)
    this.#attempts.delete(sessionId)
  }
}
