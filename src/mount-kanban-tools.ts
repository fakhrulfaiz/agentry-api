/**
 * `kanban_complete`, `kanban_block` and `kanban_comment` for a chat the dispatcher started for a card
 * (session metadata `kanban_card`). Each acts on that one card through `moveCard`; a card that is no
 * longer running (the owner moved it) refuses, so a stale chat cannot overwrite the owner's decision.
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { OwnerId } from './auth/authenticator.ts'
import { KanbanError } from './kanban/card.ts'
import type { OwnerLock } from './kanban/lock.ts'
import { moveCard } from './kanban/machine.ts'
import type { Store } from './store/store.ts'

export const KANBAN_TOOLS = ['kanban_complete', 'kanban_block', 'kanban_comment'] as const

export interface KanbanToolDeps {
  owner: OwnerId
  store: Store
  cardId: string
  sessionId: string
  lock: Pick<OwnerLock, 'run'>
  /** The chat belongs to a coding card: only its run finishes the card, so the model gets no tool to complete or block it. */
  coding?: boolean
}

type Args = Record<string, unknown>
const refuse = (message: string) => ({ ok: false, message })

/** One tool call. Returns what the model reads; never throws for bad input. */
export async function runKanbanTool(deps: KanbanToolDeps, name: string, args: Args): Promise<Record<string, unknown>> {
  const text = typeof args['summary'] === 'string' ? args['summary'] : typeof args['reason'] === 'string' ? args['reason'] : typeof args['text'] === 'string' ? args['text'] : ''
  if (name !== 'kanban_complete' && text.trim() === '') return refuse(name === 'kanban_block' ? 'give the reason you are blocked' : 'give the comment text')
  return deps.lock.run(deps.owner, async () => {
    const card = await deps.store.kanbanCards.get(deps.owner, deps.cardId)
    if (card === undefined) return refuse('this card no longer exists')
    // A coding card never moves to Done or Blocked by what a model says here: the run decides when it ends.
    if ((card.coding ?? null) !== null && name !== 'kanban_comment') return refuse('this card is run by a coding tool; its run ends it, and you cannot finish or block it from this chat')
    if (name === 'kanban_comment') {
      if (card.runs.at(-1)?.session_id !== deps.sessionId) return refuse('this card has moved on to another chat')
      const now = Math.floor(Date.now() / 1000)
      await deps.store.kanbanCards.update(deps.owner, card.id, {
        ...card,
        comments: [...card.comments, { id: `kc_${randomUUID().replaceAll('-', '')}`, author: 'agent', text: text.trim(), created_at: now }],
        revision: card.revision + 1,
        updated_at: now,
      })
      return { ok: true, message: 'Comment added.' }
    }
    if (card.status !== 'running' || card.runs.at(-1)?.session_id !== deps.sessionId) return refuse(`this card is ${card.status}; it is not waiting on this chat`)
    try {
      const all = (await deps.store.kanbanCards.list(deps.owner, { limit: 5000, order: 'asc' })).data
      const changed = moveCard(all, card, name === 'kanban_complete' ? 'done' : 'blocked', name === 'kanban_complete' ? { summary: text.trim() } : { reason: text.trim() })
      for (const c of changed) await deps.store.kanbanCards.update(deps.owner, c.id, c)
      return { ok: true, message: name === 'kanban_complete' ? 'Card done.' : 'Card blocked; the owner will see your reason.' }
    } catch (error) {
      if (error instanceof KanbanError) return refuse(error.message)
      throw error
    }
  })
}

const DEFS: Record<(typeof KANBAN_TOOLS)[number], { description: string; field: string; required: boolean }> = {
  kanban_complete: { description: 'Finish this kanban card. Give a short summary of what you delivered; it goes to the cards that depend on this one.', field: 'summary', required: true },
  kanban_block: { description: 'Stop and ask the owner for help on this kanban card. Give the reason; the card waits in Blocked until they answer.', field: 'reason', required: true },
  kanban_comment: { description: 'Add a note to this kanban card without changing its status.', field: 'text', required: true },
}

/** Register the card tools on an agent scope. */
export function mountKanbanTools(agentCtx: Context, deps: KanbanToolDeps): void {
  for (const name of KANBAN_TOOLS) {
    if (deps.coding === true && name !== 'kanban_comment') continue
    const def = DEFS[name]
    agentCtx.tools.register({
      name,
      description: def.description,
      parameters: { type: 'object', properties: { [def.field]: { type: 'string' } }, required: def.required ? [def.field] : [], additionalProperties: false },
      output: {
        schema: { type: 'string' },
        render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }],
      },
      async execute(args: unknown) {
        return JSON.stringify(await runKanbanTool(deps, name, (args ?? {}) as Args))
      },
    } as ToolDefinition)
  }
}
