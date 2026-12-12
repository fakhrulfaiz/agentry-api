/**
 * Parent validation for kanban cards: missing, duplicate and cyclic parents.
 * Adapted from `task-graph.ts` in DSH's `@deepseek-ai/dsh-experimental-agent-team` (MIT, DeepSeek).
 */
import { KanbanError, type KanbanCard } from './card.ts'

/**
 * Check `parents` as the parent list of card `id` against the other cards.
 * @throws KanbanError 400 `parent_missing`, `parent_duplicate` or `parent_cycle`.
 */
export function assertParents(cards: readonly KanbanCard[], id: string, parents: readonly string[]): void {
  const byId = new Map(cards.map(c => [c.id, c]))
  const parentsOf = (cardId: string): readonly string[] => (cardId === id ? parents : (byId.get(cardId)?.parents ?? []))
  const seen = new Set<string>()
  for (const parent of parents) {
    if (parent === id) throw new KanbanError('parent_cycle', `card "${id}" cannot be its own parent`, 400)
    if (seen.has(parent)) throw new KanbanError('parent_duplicate', `card "${id}" repeats parent "${parent}"`, 400)
    if (!byId.has(parent)) throw new KanbanError('parent_missing', `parent card "${parent}" does not exist`, 400)
    seen.add(parent)
  }
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (cardId: string): void => {
    if (visiting.has(cardId)) throw new KanbanError('parent_cycle', `parent cycle includes "${cardId}"`, 400)
    if (visited.has(cardId)) return
    visiting.add(cardId)
    for (const parent of parentsOf(cardId)) visit(parent)
    visiting.delete(cardId)
    visited.add(cardId)
  }
  visit(id)
}
