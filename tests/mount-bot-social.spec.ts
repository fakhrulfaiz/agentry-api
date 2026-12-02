/**
 * Room text is additive prompt data: they must never replace
 * the copied agent instructions or a harness-owned section.
 */

import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  ROOM_SECTION,
  ROOM_TRANSCRIPT_LIMIT,
  mountRoomInstructions,
} from '../src/mount-bot-social.ts'

type Section = { name: string; order: number; text: string }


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

  it('keeps only the last 30 transcript lines', () => {
    const { agentCtx, sections } = capture()
    const transcript = [
      ...Array.from({ length: 10 }, (_, index) => `old-${String(index)}`),
      ...Array.from({ length: 40 }, (_, index) => `new-${String(index)}`),
    ]
    mountRoomInstructions(agentCtx, { transcript })
    const room = sections.find(section => section.name === ROOM_SECTION)
    expect(room?.text).not.toContain('old-0')
    expect(room?.text).toContain('new-39')
    const roomLines = room?.text.split('\n') ?? []
    expect(roomLines.filter(line => line.startsWith('new-'))).toHaveLength(ROOM_TRANSCRIPT_LIMIT)
  })
})
