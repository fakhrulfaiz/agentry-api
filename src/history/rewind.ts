/**
 * Rewinding a chat in place. The Session log only ever grows: a rewind appends one marker, a `user/message` that takes the
 * place of everything from the chosen message to the end of what the model sees (DSH's surface replacement, as
 * compaction does). Everything logged between that message and the marker is taken back.
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

export const REWIND_KIND = 'agentry-rewind'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'agentry-rewind': { kind: 'agentry-rewind' }
  }
}

const MARKER = 'The person took back the messages that were here. Carry on as if they had never been sent.'

interface Replacing { surfaceOp?: unknown; sourceEventSeqs?: readonly number[] }

/** @returns the replaced surface range when `event` took the place of one. */
function replaced(event: SessionEvent): { startSeq: number; sources: readonly number[] } | undefined {
  const { surfaceOp, sourceEventSeqs } = event as Replacing
  const op = surfaceOp as { op?: unknown; startSeq?: unknown } | undefined
  return op?.op === 'replace' && typeof op.startSeq === 'number' ? { startSeq: op.startSeq, sources: sourceEventSeqs ?? [] } : undefined
}

/** @returns the seq a rewind marker took back from, or `undefined` for any other event. */
export function rewindStartOf(event: SessionEvent): number | undefined {
  if (event.type !== 'user/message' || (event.data as { source?: { kind?: string } }).source?.kind !== REWIND_KIND) return undefined
  return replaced(event)?.startSeq
}

/** @returns the events that no rewind took back, without the markers. */
export function liveEvents(events: readonly SessionEvent[]): SessionEvent[] {
  const live: SessionEvent[] = []
  for (const event of events) {
    const start = rewindStartOf(event)
    if (start === undefined) live.push(event)
    else while (live.length > 0 && live.at(-1)!.seq >= start) live.pop()
  }
  return live
}

/** Whether a summary stands where the message at `seq` was: the model no longer has it, so there is nothing to go back to. */
export function isSummarised(events: readonly SessionEvent[], seq: number): boolean {
  return events.some(event => event.type === 'user/message' && rewindStartOf(event) === undefined && replaced(event)?.sources.includes(seq) === true)
}

/** Takes the message at `seq`, and all the model was told after it, out of what the model sees. */
export function takeBack(session: Session, seq: number): void {
  const nodes = session.surface.nodes
  const from = nodes.findIndex(node => node === seq)
  if (from < 0) throw new Error(`event ${String(seq)} is not in what the model sees`)
  const shadowed = nodes.slice(from)
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: MARKER }], source: { kind: REWIND_KIND } }), {
    surfaceOp: { op: 'replace', startSeq: shadowed[0]!, endSeq: shadowed.at(-1)! },
    sourceEventSeqs: [...shadowed],
  })
}
