/**
 * What the agent that answers a chat is writing now, for whoever has the chat open: its words come long before the step
 * that is saved. Shown only: what is kept never depends on it. A client that opens the chat later gets the newest frame.
 */
import type { OAISessionEvent } from '../types.ts'
import type { CodingStep } from './runs.ts'

/** A piece of what the agent does before it is a step. */
export type LivePiece = { kind: 'text'; text: string } | { kind: 'thinking'; line?: string } | { kind: 'tool'; name: string }
export type WritingEvent = Extract<OAISessionEvent, { type: 'agent.session.writing' }>
type Doing = NonNullable<WritingEvent['doing']>

/** Least time between two frames of a chat; each has the whole text so far. */
export const LIVE_FRAME_MS = 120
export const MAX_LIVE_TEXT = 32 * 1024

export interface LiveWriter {
  piece(piece: LivePiece): void
  /** After the step went to the chat. Text is saved only with the step after it, so it stays shown until then. */
  step(step: CodingStep): void
  /** `isShown`: the answer follows as the chat's own message, which takes the place of these words. */
  end(isShown: boolean): void
}

export class LiveWords {
  readonly #now = new Map<string, WritingEvent>()

  constructor(private readonly emit: (event: WritingEvent) => void, private readonly newId: () => string) {}

  /** The newest frame of a chat whose agent is at work. */
  of(chat: string): WritingEvent | undefined {
    return this.#now.get(chat)
  }

  open(chat: string): LiveWriter {
    let held = ''
    let writing = ''
    let doing: Doing | undefined
    let timer: NodeJS.Timeout | undefined
    let shownAt = 0
    let isOver = false
    const send = (): void => {
      clearTimeout(timer)
      timer = undefined
      shownAt = Date.now()
      const text = [held, writing].filter(part => part !== '').join('\n\n')
      const event: WritingEvent = { type: 'agent.session.writing', event_id: this.newId(), session_id: chat, text: text.slice(0, MAX_LIVE_TEXT), ...(doing === undefined ? {} : { doing }) }
      this.#now.set(chat, event)
      this.emit(event)
    }
    const show = (): void => {
      if (isOver || timer !== undefined) return
      const wait = shownAt + LIVE_FRAME_MS - Date.now()
      if (wait <= 0) send()
      else timer = setTimeout(send, wait).unref()
    }
    return {
      piece: (piece) => {
        if (piece.kind === 'text') { writing += piece.text; doing = undefined } else doing = piece.kind === 'thinking' ? { kind: 'thinking', ...(piece.line === undefined ? {} : { line: piece.line }) } : { kind: 'tool', name: piece.name }
        show()
      },
      step: (step) => {
        // A helper's step does not close what the agent itself is writing.
        if (isOver || step.parent !== undefined) return
        held = step.kind === 'message' ? step.text : ''
        writing = ''
        doing = undefined
        send()
      },
      end: (isShown) => {
        if (isOver) return
        isOver = true
        clearTimeout(timer)
        this.#now.delete(chat)
        if (!isShown) this.emit({ type: 'agent.session.writing', event_id: this.newId(), session_id: chat, text: '' })
      },
    }
  }
}
