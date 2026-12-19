/**
 * How a kanban card's chat ends: `idle` at the end of a turn with no open approval and no delegated work still
 * running, `failed` when it fails or runs past two hours (the clock stops while the chat waits for the owner). Work the card's agent handed to a helper or a coding tool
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
    const arm = () => setTimeout(() => { done('failed') }, capMs)
    let cap = arm()
    const dispose = deps.subscribe(sessionId, (event) => {
      if (event.session !== undefined) {
        const waited = pending > 0
        pending = (event.session.required_actions ?? []).filter(a => a.type === 'approval').length
        // Waiting for the owner is not running: no limit while it waits, a new one after.
        if (pending > 0) clearTimeout(cap)
        else if (waited) cap = arm()
      }
      if (event.type === 'agent.session.turn.failed' || event.type === 'agent.session.failed') done('failed')
      else if ((event.type === 'agent.session.idle' || event.type === 'agent.session.turn.completed') && pending === 0 && !deps.open.isOpen(sessionId)) done('idle')
    })
  })
}
