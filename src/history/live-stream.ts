/**
 * What DSH's own agent writes and thinks right now, for whoever has the chat open: a step is saved only when it ends,
 * which can take a minute for an agent that works elsewhere (Agent dock). Shown only, like the words of a brain.
 */
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { LiveWords, LiveWriter } from '../coding/live-words.ts'
import { SHOW_APP_TOOL } from '../mount-show-app.ts'

interface Attempt { id: string; writer: LiveWriter; thought: string }

export class LiveStream {
  readonly #attempts = new Map<string, Attempt>()

  constructor(private readonly words: Pick<LiveWords, 'open'>) {}

  /** Take one assistant stream frame of a session. DSH saves the step before it sends `end`, so the words can go then. */
  accept(sessionId: string, frame: AssistantStreamFrame): void {
    let attempt = this.#attempts.get(sessionId)
    if (attempt !== undefined && (frame.type === 'end' || attempt.id !== frame.attemptId)) {
      this.#attempts.delete(sessionId)
      attempt.writer.end(false)
      attempt = undefined
    }
    if (frame.type !== 'chunk') return
    const { chunk } = frame
    // An app that is being written is shown itself.
    if (chunk.type === 'tool-call-delta' ? chunk.name === undefined || chunk.name === SHOW_APP_TOOL : (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta') || chunk.text === '') return
    if (attempt === undefined) {
      attempt = { id: frame.attemptId, writer: this.words.open(sessionId), thought: '' }
      this.#attempts.set(sessionId, attempt)
    }
    if (chunk.type === 'text-delta') attempt.writer.piece({ kind: 'text', text: chunk.text })
    else if (chunk.type === 'tool-call-delta') attempt.writer.piece({ kind: 'tool', name: chunk.name! })
    else if (chunk.type === 'reasoning-delta') {
      attempt.thought += chunk.text
      attempt.thought = attempt.thought.slice(attempt.thought.lastIndexOf('\n') + 1)
      attempt.writer.piece({ kind: 'thinking', line: attempt.thought.slice(0, 200) })
    }
  }

  dispose(): void {
    for (const attempt of this.#attempts.values()) attempt.writer.end(true)
    this.#attempts.clear()
  }
}
