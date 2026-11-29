/** Task 7: counters, proposals, audit and the review log in the API store, keyed by owner + agent. */
import { describe, expect, it } from 'vitest'
import { createLedgerLearningStore } from '../src/self-learning-ledger.ts'
import { resolveConfig } from '../src/self-learning/config.ts'
import { MemoryStore } from './support/memory-store.ts'

const principal = (id: string, agentId?: string) => ({ kind: 'owner' as const, id, ...(agentId === undefined ? {} : { agentId }) })
const skill = { name: 'x-skill', description: 'd', body: '# b\n\n1. s', provenance: { sessionId: 's', model: 'm', at: 'now', trigger: 'user' as const } }

describe('ledger learning store', () => {
  it('keeps counters, proposals and audit per owner and agent', async () => {
    const memory = new MemoryStore()
    const store = createLedgerLearningStore(() => memory)
    await store.bumpCounters(principal('alice', 'a1'), { userTurns: 2, reviewCalls: 1 }, 's1')
    await store.bumpCounters(principal('alice', 'a1'), { userTurns: 1 }, 's1')
    expect(await store.getCounters(principal('alice', 'a1'), 's1')).toMatchObject({ userTurns: 3, reviewCalls: 1 })
    expect(await store.getCounters(principal('alice', 'a2'), 's1')).toMatchObject({ userTurns: 0, reviewCalls: 0 })
    expect(await store.getCounters(principal('bob', 'a1'), 's1')).toMatchObject({ userTurns: 0 })

    const row = await store.insertProposal(principal('alice', 'a1'), skill, { status: 'quarantined' })
    expect((await store.listProposals(principal('alice', 'a1'), 'quarantined')).map(r => r.id)).toEqual([row.id])
    expect(await store.listProposals(principal('alice', 'a2'))).toEqual([])
    expect((await store.updateProposalStatus(row.id, principal('alice', 'a1'), 'rejected'))?.status).toBe('rejected')
    expect(await store.updateProposalStatus(row.id, principal('bob', 'a1'), 'rejected')).toBeUndefined()

    await store.appendAudit(principal('alice', 'a1'), { action: 'review-decision', at: new Date().toISOString(), detail: { n: 1 } })
    expect(memory.ledgerAuditOf('alice', 'a1').map(r => r.action)).toEqual(['review-decision'])
    expect(memory.ledgerAuditOf('alice', 'a2')).toEqual([])
  })

  it('sums review usage for the owner across agents, this month only', async () => {
    const memory = new MemoryStore()
    const store = createLedgerLearningStore(() => memory)
    const now = new Date()
    await store.recordReview(principal('alice', 'a1'), { at: now.toISOString(), inputTokens: 100, outputTokens: 20, outcome: 'decision' })
    await store.recordReview(principal('alice', 'a2'), { at: now.toISOString(), inputTokens: 50, outputTokens: 5, outcome: 'failed' })
    await store.recordReview(principal('alice', 'a2'), { at: new Date(Date.UTC(2020, 0, 5)).toISOString(), inputTokens: 999, outputTokens: 1, outcome: 'decision' })
    await store.recordReview(principal('bob', 'a1'), { at: now.toISOString(), inputTokens: 7, outputTokens: 7, outcome: 'decision' })
    expect(await store.reviewUsage(principal('alice', 'a1'), now)).toEqual({ reviewsToday: 2, reviewsThisMonth: 2, tokensThisMonth: 175 })
    expect(await store.reviewUsage(principal('bob'), now)).toEqual({ reviewsToday: 1, reviewsThisMonth: 1, tokensThisMonth: 14 })
    expect(await memory.learningLedger.reviewsByAgent('alice' as never, Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000))).toEqual([
      { agent_id: 'a1', reviews: 1, input_tokens: 100, output_tokens: 20 },
      { agent_id: 'a2', reviews: 1, input_tokens: 50, output_tokens: 5 },
    ])
  })
})

describe('review limits config', () => {
  it('defaults, and the environment overrides the file', () => {
    expect(resolveConfig({}).limits).toMatchObject({ maxReviewsPerDay: 200, maxReviewTokensPerMonth: 5_000_000 })
    process.env['AGENTRY_LEARNING_MAX_REVIEWS_PER_DAY'] = '7'
    try {
      expect(resolveConfig({ limits: { maxReviewsPerDay: 3 } }).limits.maxReviewsPerDay).toBe(7)
      process.env['AGENTRY_LEARNING_MAX_REVIEWS_PER_DAY'] = 'many'
      expect(() => resolveConfig({})).toThrow(/AGENTRY_LEARNING_MAX_REVIEWS_PER_DAY/)
    } finally {
      delete process.env['AGENTRY_LEARNING_MAX_REVIEWS_PER_DAY']
    }
  })
})
