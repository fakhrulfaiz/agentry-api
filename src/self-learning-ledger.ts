/**
 * The plugin's `LearningStore` for the Agentry host: counters, proposals (refusals included), audit and
 * the review log live in Postgres, keyed by owner + agent, instead of in files. Several API servers share
 * them, and nothing is written under the plugin's memory directory.
 */

import { randomUUID } from 'node:crypto'
import type { OwnerId } from './auth/authenticator.ts'
import type { LearningPrincipal, SkillProposal } from 'dsh-self-learning'
import {
  applyCounterUpdate,
  normalizeCounterFile,
  usagePeriods,
  validateCounterUpdate,
  viewCounters,
  type CounterUpdate,
  type LearningCounters,
  type LearningStore,
  type ProposalOptions,
  type ProposalStatus,
  type ReviewLogEntry,
  type ReviewUsage,
  type StoredProposal,
} from 'dsh-self-learning'
import type { Store } from './store/store.ts'

const seconds = (iso: string): number => {
  const ms = Date.parse(iso)
  return Math.floor((Number.isFinite(ms) ? ms : Date.now()) / 1000)
}

/** @param store - the API's store (read at use time, so a late-attached store works). `reviewed`: a review ended, well or not. */
export function createLedgerLearningStore(store: () => Store, reviewed?: (owner: OwnerId, agentId: string) => void): LearningStore {
  const scope = (principal: LearningPrincipal): { owner: OwnerId; agent: string } => {
    if (principal.kind !== 'owner') throw new Error('self-learning: the API store needs an owner principal')
    return { owner: principal.id as OwnerId, agent: principal.agentId ?? '' }
  }
  const ledger = () => store().learningLedger

  return {
    root: '',
    async getCounters(principal, sessionId) {
      const { owner, agent } = scope(principal)
      return viewCounters(normalizeCounterFile(await ledger().getState(owner, agent, 'counters', '')), sessionId)
    },
    async bumpCounters(principal, update: CounterUpdate, sessionId): Promise<LearningCounters> {
      validateCounterUpdate(update)
      const { owner, agent } = scope(principal)
      const next = await ledger().mutateState(owner, agent, 'counters', '', current => applyCounterUpdate(normalizeCounterFile(current), update, sessionId))
      return viewCounters(normalizeCounterFile(next), sessionId)
    },
    async insertProposal(principal, proposal: StoredProposal['proposal'], options: ProposalOptions = {}) {
      const { owner, agent } = scope(principal)
      const at = new Date().toISOString()
      const row: StoredProposal = {
        id: options.id ?? randomUUID(),
        principal: { kind: principal.kind, id: principal.id },
        status: options.status ?? 'pending',
        proposal,
        createdAt: at,
        updatedAt: at,
        ...(options.location === undefined ? {} : { location: options.location }),
      }
      await ledger().mutateState(owner, agent, 'proposal', row.id, () => row)
      return row
    },
    async getProposal(id, principal) {
      const { owner, agent } = scope(principal)
      return await ledger().getState(owner, agent, 'proposal', id) as StoredProposal | undefined
    },
    async listProposals(principal, status?: ProposalStatus) {
      const { owner, agent } = scope(principal)
      return (await ledger().listState(owner, agent, 'proposal') as StoredProposal[])
        .filter(row => status === undefined || row.status === status)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    },
    async updateProposalStatus(id, principal, status) {
      const { owner, agent } = scope(principal)
      if (await ledger().getState(owner, agent, 'proposal', id) === undefined) return undefined
      return await ledger().mutateState(owner, agent, 'proposal', id, current => (current === undefined ? current : { ...(current as StoredProposal), status, updatedAt: new Date().toISOString() })) as StoredProposal
    },
    // Notes live in `agent_notes` and skills in `skills`; the ledger keeps neither.
    getMemory: () => Promise.resolve({ version: 0, user: '', agent: '' }),
    putMemory: () => Promise.resolve(),
    // The API's skill provider counts each load itself.
    recordUsage: () => Promise.resolve(),
    async appendAudit(principal, entry) {
      const { owner, agent } = scope(principal)
      await ledger().appendAudit(owner, agent, { at: seconds(entry.at), action: entry.action, actor: entry.actor, proposal_id: entry.proposalId, detail: entry.detail })
      if (entry.action === 'review-decision') reviewed?.(owner, agent)
    },
    writePendingSkill(_principal: LearningPrincipal, _proposal: SkillProposal) {
      return Promise.reject(new Error('self-learning: the API host stages skills through its sink, not the ledger'))
    },
    async recordReview(principal, entry: ReviewLogEntry) {
      const { owner, agent } = scope(principal)
      await ledger().recordReview(owner, agent, { at: seconds(entry.at), input_tokens: entry.inputTokens, output_tokens: entry.outputTokens, outcome: entry.outcome })
    },
    async reviewUsage(principal, now): Promise<ReviewUsage> {
      const { owner } = scope(principal)
      const { dayStart, monthStart } = usagePeriods(now)
      const totals = await ledger().reviewTotals(owner, seconds(dayStart), seconds(monthStart))
      return { reviewsToday: totals.day_reviews, reviewsThisMonth: totals.month_reviews, tokensThisMonth: totals.month_tokens }
    },
  }
}
