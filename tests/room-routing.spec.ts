/**
 * Room routing is explicit: shared names are refused, @everyone is ordered,
 * and a normal line has exactly one responder unless the room says otherwise.
 */

import { describe, expect, it } from 'vitest'
import type { BotProfile, Room } from '../src/types.ts'
import { resolveMentions, respondersFor } from '../src/room-routing.ts'

function bot(id: string, name: string, handle: string): BotProfile {
  return {
    id,
    bot_id: id,
    object: 'bot',
    owner_id: 'alice',
    source_agent_id: null,
    name,
    description: null,
    handle,
    greeting: null,
    social_prompt: null,
    presence: 'available',
    contact_scope: null,
    created_at: 1_764_438_400,
    updated_at: 1_764_438_400,
  }
}

function room(patch: Partial<Room> = {}): Room {
  return {
    id: 'room_1',
    object: 'room',
    owner_id: 'alice',
    kind: 'group',
    name: 'Ops',
    responder_mode: 'mentions',
    lead_bot_id: 'ada',
    member_bot_ids: ['ada', 'ada-b'],
    active_bot_id: null,
    busy: false,
    created_at: '2026-11-30T00:00:00.000Z',
    updated_at: '2026-11-30T00:00:00.000Z',
    ...patch,
  }
}

const ada = bot('ada', 'Ada', 'ada')
const adaB = bot('ada-b', 'Ada B', 'ada-b')

describe('resolveMentions', () => {
  it('refuses a shared partial name without a pick', () => {
    const result = resolveMentions('@Ada please help', [ada, adaB])
    expect(result.ambiguous).toBe(true)
    expect(result.botIds).toEqual(expect.arrayContaining(['ada', 'ada-b']))
  })

  it('resolves a full name and @everyone in member order', () => {
    expect(resolveMentions('@Ada B please help', [ada, adaB])).toEqual({ botIds: ['ada-b'], ambiguous: false })
    expect(resolveMentions('@everyone status please', [ada, adaB])).toEqual({ botIds: ['ada', 'ada-b'], ambiguous: false })
  })

  it('ignores mentions at a word boundary and honours handles', () => {
    expect(resolveMentions('mail ada@example.com', [ada, adaB]).botIds).toEqual([])
    expect(resolveMentions('ask @ada-b now', [ada, adaB]).botIds).toEqual(['ada-b'])
  })
})

describe('respondersFor', () => {
  it('answers no one in a mentions-only group and only the lead in lead mode', () => {
    expect(respondersFor(room(), 'hello', [ada, adaB])).toEqual({ botIds: [], ambiguous: false })
    expect(respondersFor(room({ responder_mode: 'lead' }), 'hello', [ada, adaB]))
      .toEqual({ botIds: ['ada'], ambiguous: false })
  })

  it('maps a DM to its single member and honours active and everyone responders', () => {
    const dm = room({ kind: 'dm', member_bot_ids: ['ada'], lead_bot_id: 'ada' })
    expect(respondersFor(dm, 'hello', [ada])).toEqual({ botIds: ['ada'], ambiguous: false })
    expect(respondersFor(room({ active_bot_id: 'ada-b' }), 'hello', [ada, adaB]))
      .toEqual({ botIds: ['ada-b'], ambiguous: false })
    expect(respondersFor(room({ responder_mode: 'everyone' }), 'hello', [ada, adaB]))
      .toEqual({ botIds: ['ada', 'ada-b'], ambiguous: false })
  })

  it('does not answer when a mention is ambiguous', () => {
    expect(respondersFor(room({ responder_mode: 'lead' }), '@Ada hello', [ada, adaB]))
      .toEqual({ botIds: [], ambiguous: true })
  })
})
