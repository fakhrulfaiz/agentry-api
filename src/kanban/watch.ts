/**
 * How a kanban card's chat ends: `idle` at the end of a turn with no open approval and no delegated work still
 * running, `failed` when it fails or runs past two hours. Work the card's agent handed to a helper or a coding tool
 * answers after the first idle, so the card waits for it.
 */
import type { OpenDelegations } from '../delegation/open.ts'

type CardEvent = { type: string; session?: { required_actions?: { type?: string }[] } }

export interface CardWatchDeps {
  subscribe(sessionId: string, listener: (event: CardEvent) => void): () => void
  open: Pick<OpenDelegations, 'isOpen'>
}

/** @returns how the chat ended. */
export function watchCardTurn(deps: CardWatchDeps, sessionId: string, capMs = 7_200_000): Promise<'idle' | 'failed'> {
  return new Promise<'idle' | 'failed'>((resolve) => {
    let pending = 0
    const done = (outcome: 'idle' | 'failed'): void => { clearTimeout(cap); dispose(); resolve(outcome) }
    const cap = setTimeout(() => { done('failed') }, capMs)
    const dispose = deps.subscribe(sessionId, (event) => {
      if (event.session !== undefined) pending = (event.session.required_actions ?? []).filter(a => a.type === 'approval').length
      if (event.type === 'agent.session.turn.failed' || event.type === 'agent.session.failed') done('failed')
      else if ((event.type === 'agent.session.idle' || event.type === 'agent.session.turn.completed') && pending === 0 && !deps.open.isOpen(sessionId)) done('idle')
    })
  })
}
