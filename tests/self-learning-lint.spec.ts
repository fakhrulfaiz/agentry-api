/**
 * Phase 3 Task 2: lint is a tool-time correction loop, not quarantine. These
 * are the three rules the plan names, adapted from Hermes' `skill_linter.py`
 * (MIT, Nous Research).
 */

import { describe, expect, it } from 'vitest'
import { lintSkillProposal, SKILL_LINT_LIMITS } from '../src/self-learning/lint.ts'

const valid = { description: 'Review a release checklist before shipping', body: '# Release checklist\n\n1. Gather the notes.\n2. Verify the checklist.' }

describe('self-learning skill lint', () => {
  it('accepts one short description, a title and steps', () => {
    expect(lintSkillProposal(valid)).toEqual([])
  })

  it('refuses a description that is not one line of at most 160 characters', () => {
    expect(lintSkillProposal({ ...valid, description: `${'x'.repeat(SKILL_LINT_LIMITS.descriptionChars)}` })).toEqual([])
    const long = lintSkillProposal({ ...valid, description: 'x'.repeat(SKILL_LINT_LIMITS.descriptionChars + 1) })
    expect(long.join(' ')).toContain('160 characters')
    const multi = lintSkillProposal({ ...valid, description: 'Review releases\nThen ship them' })
    expect(multi.join(' ')).toContain('one line')
  })

  it('refuses a body without a title or steps', () => {
    expect(lintSkillProposal({ ...valid, body: 'Just do it.' }).join(' ')).toContain('title')
    expect(lintSkillProposal({ ...valid, body: '# Release checklist\n\nSome prose.' }).join(' ')).toContain('steps')
  })

  it('refuses a duplicated rule line outside fenced examples', () => {
    const body = '# Release checklist\n\n1. Always verify the checklist.\n2. Always verify the checklist.\n\n```text\nrepeat this line\nrepeat this line\n```'
    expect(lintSkillProposal({ ...valid, body }).join(' ')).toContain('duplicated rule')
  })
})
