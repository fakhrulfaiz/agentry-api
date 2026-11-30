/**
 * The maker must not create a second bot: the UI creates the copy before the
 * maker chat opens and tells the maker the new bot id.
 */

import { describe, expect, it } from 'vitest'
import { MAKER_AGENT_INSTRUCTIONS } from '../src/builtin-agents.ts'

describe('maker instructions', () => {
  it('tells the maker the bot copy already exists and forbids bot_create', () => {
    expect(MAKER_AGENT_INSTRUCTIONS).toMatch(/copy is already made/i)
    expect(MAKER_AGENT_INSTRUCTIONS).toMatch(/never call bot_create/i)
    expect(MAKER_AGENT_INSTRUCTIONS).not.toContain('Call bot_create')
  })
})
