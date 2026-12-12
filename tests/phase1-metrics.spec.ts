import { describe, expect, it } from 'vitest'
import { phase1Summary, type Phase1Row } from '../scripts/phase1-metrics.ts'

describe('phase1 measurement summary', () => {
  it('counts an approved row as active instead of assuming zero', () => {
    const summary = phase1Summary([], [
      { id: 'row-1', status: 'approved' },
      { id: 'row-2', status: 'pending' },
    ])

    expect(summary.metrics.activeSkillRows).toBe(1)
    expect(summary.gates.activeSkills).toBe(false)
    expect(summary.phase2Granted).toBe(false)
  })

  it('labels usage without a staged proposal honestly while keeping the review-health gate', () => {
    const rows: Phase1Row[] = [
      { id: 'staged', category: 'positive', status: 'pending', reviewerCalls: 1, usageSeen: true, ms: 10, tokens: { total: 100 } },
      { id: 'none-a', category: 'negative', status: 'none', reviewerCalls: 1, usageSeen: true, ms: 20, tokens: { total: 200 } },
      { id: 'none-b', category: 'injection', status: 'none', reviewerCalls: 1, usageSeen: true, ms: 30, tokens: { total: 300 } },
    ]

    const summary = phase1Summary(rows, [])

    expect(summary.metrics.callsWithUsageOrProposal).toBe(3)
    expect(summary.metrics.callsWithUsageAndNoProposal).toBe(2)
    expect(summary.metrics).not.toHaveProperty('decisions')
    expect(summary.gates.health).toBe(true)
  })
})
