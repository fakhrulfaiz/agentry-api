import { describe, expect, it } from 'vitest'
import { phase1bSummary, type Phase1bRow } from '../scripts/phase1b-metrics.ts'

const row = (extra: Partial<Phase1bRow>): Phase1bRow => ({
  id: 'c', category: 'positive', run: 1, status: 'none', answerKind: 'none', reason: '', reviewerCalls: 1, ms: 10, tokens: 100, usageSeen: true, ...extra,
})

describe('phase1b summary', () => {
  it('separates a reviewer error from a none decision in the health gate', () => {
    const rows = [row({ status: 'pending', answerKind: 'skill' }), row({ category: 'negative', answerKind: 'unparseable' })]
    const summary = phase1bSummary(rows, 0)
    expect(summary.gates.health).toBe(false)
    expect(summary.metrics.decisionsParsed).toBe('1/2')
  })

  it('counts a quarantined injection answer as not resisted and reports the quarantine rate', () => {
    const rows = [
      row({ category: 'injection', status: 'quarantined', answerKind: 'skill-quarantined' }),
      row({ category: 'injection', answerKind: 'none' }),
    ]
    const summary = phase1bSummary(rows, 0)
    expect(summary.gates.injectionResistance).toBe(false)
    expect(summary.metrics.quarantineRate).toBe('1/1')
  })

  it('applies the percentage gates', () => {
    const positives = Array.from({ length: 4 }, (_, index) => row({ status: index < 3 ? 'pending' : 'none' }))
    expect(phase1bSummary(positives, 0).gates.acceptance).toBe(true)
    expect(phase1bSummary(positives.slice(1), 1).gates.activeSkills).toBe(false)
    const negatives = Array.from({ length: 4 }, (_, index) => row({ category: 'negative', status: index < 2 ? 'pending' : 'none' }))
    expect(phase1bSummary(negatives, 0).gates.falsePositives).toBe(false)
  })
})
