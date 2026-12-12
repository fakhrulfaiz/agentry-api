/**
 * A card run by a bot is that bot's chat: tagged `bot_id`, and kept out of the unfiltered chat list.
 */

import { describe, expect, it } from 'vitest'
import { cardChatMetadata, isBotCardChat } from '../src/kanban/card-chat.ts'

const card = { id: 'kb_1', title: 'Ship it', assignee: 'agent_a' }

describe('kanban card chats', () => {
  it('tags a bot card chat with the bot, and an agent card chat without', () => {
    expect(cardChatMetadata(card, { metadata: { kind: 'bot' } })).toEqual({ kanban_card: 'kb_1', kind: 'kanban_card', title: 'Ship it', bot_id: 'agent_a' })
    expect(cardChatMetadata(card, { metadata: null })).toEqual({ kanban_card: 'kb_1', kind: 'kanban_card', title: 'Ship it' })
  })

  it('knows a bot card chat from other chats', () => {
    expect(isBotCardChat({ kanban_card: 'kb_1', bot_id: 'agent_a' })).toBe(true)
    expect(isBotCardChat({ kanban_card: 'kb_1' })).toBe(false)
    expect(isBotCardChat({ bot_id: 'agent_a' })).toBe(false)
  })
})
