/**
 * Bot social and room text are additive prompt data: they must never replace
 * the copied agent instructions or a harness-owned section.
 */

import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { mountAgentInstructions } from '../src/mount-instructions.ts'
import {
  BOT_SOCIAL_SECTION,
  BOT_SOCIAL_MAX_BYTES,
  ROOM_SECTION,
  ROOM_TRANSCRIPT_LIMIT,
  mountBotSocialInstructions,
  mountRoomInstructions,
} from '../src/mount-bot-social.ts'

type Section = { name: string; order: number; text: string }

const HARNESS_OWNED = new Set([
  'deployment:persona-prefix',
  'agents-api:identity',
  'agents-api:instructions',
  'agents-api:workspace-guidance',
  'agents-api:notes',
])

function capture() {
  const sections: Section[] = []
  const agentCtx = {
    get: (name: string) => name === 'systemPrompt' ? {} : undefined,
    systemPrompt: {
      section: (section: Section) => { sections.push(section) },
    },
  } as unknown as Context
  return { agentCtx, sections }
}

describe('bot prompt sections', () => {
  it('adds bot-social and room sections without changing the copied instructions', () => {
    const { agentCtx, sections } = capture()
    mountAgentInstructions(agentCtx, 'Original SOUL')
    const before = sections.map(section => ({ ...section }))
    const social = 'Warm and concise. '.repeat(30).trim()
    const transcript = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`)

    mountBotSocialInstructions(agentCtx, social)
    mountRoomInstructions(agentCtx, {
      roomName: 'Ops',
      roster: ['ada', 'bob'],
      transcript,
      activeBotHandle: 'ada',
    })

    expect(sections.find(section => section.name === 'agents-api:instructions'))
      .toEqual(before.find(section => section.name === 'agents-api:instructions'))
    expect(sections.find(section => section.name === BOT_SOCIAL_SECTION))
      .toEqual({ name: BOT_SOCIAL_SECTION, order: 13, text: social })
    const room = sections.find(section => section.name === ROOM_SECTION)
    expect(room?.order).toBe(14)
    expect(room?.text).toContain('Ops')
    expect(room?.text).toContain('@ada')
    expect(room?.text).toContain('@bob')
    expect(room?.text).toContain('line 30')

    const added = sections.slice(before.length)
    expect(added.every(section => !HARNESS_OWNED.has(section.name))).toBe(true)
    const names = sections.map(section => section.name)
    expect(new Set(names).size).toBe(names.length)
  })

  it('bounds social text by bytes and keeps only the last 30 transcript lines', () => {
    const { agentCtx, sections } = capture()
    mountBotSocialInstructions(agentCtx, '界'.repeat(1500))
    const social = sections.find(section => section.name === BOT_SOCIAL_SECTION)
    expect(Buffer.byteLength(social?.text ?? '', 'utf8')).toBeLessThanOrEqual(BOT_SOCIAL_MAX_BYTES)

    const transcript = [
      ...Array.from({ length: 10 }, (_, index) => `old-${String(index)}`),
      ...Array.from({ length: 40 }, (_, index) => `new-${String(index)}`),
    ]
    mountRoomInstructions(agentCtx, {
      roomName: 'Ops',
      roster: ['ada'],
      transcript,
      activeBotHandle: 'ada',
    })
    const room = sections.find(section => section.name === ROOM_SECTION)
    expect(room?.text).not.toContain('old-0')
    expect(room?.text).toContain('new-39')
    const roomLines = room?.text.split('\n') ?? []
    expect(roomLines.filter(line => line.startsWith('new-'))).toHaveLength(ROOM_TRANSCRIPT_LIMIT)
  })

  it('skips empty social text', () => {
    const { agentCtx, sections } = capture()
    mountBotSocialInstructions(agentCtx, '   ')
    expect(sections.map(section => section.name)).not.toContain(BOT_SOCIAL_SECTION)
  })
})
