/**
 * The metadata of a card's chat. A bot's card chat carries `bot_id` (its usage, problems and files count for the
 * bot) and, like other bot conversations, is left out of the chat list unless asked for by bot.
 */
import { isBotAgent } from '../agent-kind.ts'
import type { KanbanCard } from './card.ts'

export function cardChatMetadata(card: Pick<KanbanCard, 'id' | 'title' | 'assignee'> & { coding?: KanbanCard['coding'] }, agent: { metadata?: Record<string, string> | null }): Record<string, string> {
  const base = { kanban_card: card.id, kind: 'kanban_card', title: card.title, ...(card.coding == null ? {} : { kanban_coding: 'true' }) }
  return isBotAgent(agent) && card.assignee !== null ? { ...base, bot_id: card.assignee } : base
}

export function isBotCardChat(metadata: Record<string, string> | undefined): boolean {
  return metadata?.['kanban_card'] !== undefined && metadata['bot_id'] !== undefined
}
