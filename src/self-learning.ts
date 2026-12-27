import type { Context } from '@deepseek-ai/cordis'
import { AuxiliaryModel } from '@deepseek-ai/dsh-auxiliary-model'
import { resolveConfig, type RawConfig, type ResolvedConfig } from './self-learning/config.ts'
import { filesystemReviewRead, reviewAgent, type ReviewAgentStats } from './self-learning/review-agent.ts'
import { review, type ReviewLogger, type ReviewedProposal } from './self-learning/reviewer.ts'
import { openLearningStore, type CounterUpdate, type LearningStore } from './self-learning/store.ts'
import { holdsSecret, SECRET_REFUSED } from './self-learning/secrets.ts'
import { isApiHost, registerTurnHook } from './self-learning/session.ts'
import { createSkillSink, type StageProposal } from './self-learning/sink.ts'
import { createFileLearningBackend } from './self-learning/backend.ts'
import { createConsolidator, runCurator } from './self-learning/curator.ts'
import { registerStandalone } from './self-learning/standalone.ts'
import { checkLearnArgs, learnProvenance } from './self-learning/learn.ts'
import type {
  AgentLearningTarget,
  CurationReport,
  LearnSkillInput,
  LearnSkillResult,
  LearningBackend,
  LearningPrincipal,
  LearningReviewRead,
  MemoryProposal,
  MemorySnapshot,
  NoteSinkResult,
  ProposalInput,
  SelfLearningService,
  SkillProposal,
  SkillSinkResult,
  TranscriptSlice,
  TurnCompleteInput,
} from './self-learning/contract.ts'

export const name = 'self-learning'

/** Backwards-compatible name for the pre-resolution config shape from Task 1. */
export type SelfLearningConfig = RawConfig

const HOUR_MS = 60 * 60 * 1000

/** A reviewer pass either produced a decision (including "none") or failed to produce one. */
type ReviewOutcome = 'decision' | 'failed'

/** The reviewer outcome plus how many correction retries it spent (each one counts in the hourly cap). */
interface ReviewRun { outcome: ReviewOutcome; retries: number; inputTokens: number; outputTokens: number }

/** Late-bound DSH services: resolving `llm` during `apply` would need an injection fiber. */
export interface SelfLearningRuntime {
  resolveLlm?: () => unknown
  /** The model for side jobs, as `provider/model`, for a chat that ran on `model`. */
  resolveModel?: (model: string) => Promise<string>
  /** Host-scoped read catalog for the fork; the plugin falls back to its own drafts. */
  resolveReviewRead?: () => LearningReviewRead | undefined
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function collectingLogger(warnings: string[]): ReviewLogger {
  return {
    warn: (...args: unknown[]) => {
      const message = args.map(part => (part instanceof Error ? part.message : String(part))).join(' ')
      if (message !== '') warnings.push(message)
    },
  }
}

/**
 * Serialize one principal's bookkeeping. The hook is fire-and-forget, so several
 * completions can arrive together; without this queue they all read the same
 * counter snapshot and every one of them misses (or duplicates) a review.
 */
function lockMap(): <T>(key: string, work: () => Promise<T>) => Promise<T> {
  const locks = new Map<string, Promise<void>>()
  return async <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const previous = locks.get(key) ?? Promise.resolve()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const chain = previous.then(() => gate)
    locks.set(key, chain)
    await previous
    try {
      return await work()
    } finally {
      release()
      if (locks.get(key) === chain) locks.delete(key)
    }
  }
}

/** Keep the most recent transcript slices inside the reviewer's character budget. */
function boundedTranscript(transcript: readonly TranscriptSlice[], maxChars: number): TranscriptSlice[] {
  const budget = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 0
  const slices: TranscriptSlice[] = []
  let used = 0
  for (let index = transcript.length - 1; index >= 0 && used < budget; index -= 1) {
    const slice = transcript[index]
    if (slice === null || typeof slice !== 'object' || typeof slice.text !== 'string') continue
    const room = budget - used
    const text = slice.text.length > room ? slice.text.slice(slice.text.length - room) : slice.text
    if (text === '') continue
    slices.push({ role: slice.role, text })
    used += text.length
  }
  return slices.reverse()
}

class SelfLearning implements SelfLearningService {
  readonly version = 1 as const

  /** The file store of a plain profile; undefined while disabled (no memory directory is created then). */
  private readonly fileStore: LearningStore | undefined

  /** The host's own store (Postgres in the API), once it is published; counters, audit and review log go there. */
  get store(): LearningStore | undefined {
    return this.hostedStore() ?? this.fileStore
  }

  /** Associates one reviewed proposal with the unchanged Task 6 `proposeSkill` input. */
  private readonly reviewed = new WeakMap<ProposalInput, StageProposal>()

  /** The agent a reviewed proposal belongs to, kept beside `reviewed` (the public `ProposalInput` has no room for it). */
  private readonly targets = new WeakMap<ProposalInput, AgentLearningTarget | undefined>()

  /** One queue per principal: read, review decision and counter write are one turn-sized step. */
  private readonly turnLocks = lockMap()

  constructor(
    private readonly config: ResolvedConfig,
    store?: LearningStore,
    private readonly runtime: SelfLearningRuntime = {},
    private readonly sink?: ReturnType<typeof createSkillSink>,
    private readonly backendFor: () => LearningBackend | undefined = () => undefined,
    private readonly apiMode: () => boolean = () => false,
    private readonly hostedStore: () => LearningStore | undefined = () => undefined,
    /** Injected so curator tests never sleep. */
    private readonly clock: () => Date = () => new Date(),
  ) {
    this.fileStore = store
  }

  /**
   * Resolve at use time: Cordis starts plugin fibers in parallel, so an API
   * host's backend may be published after `apply` has already run.
   */
  private get backend(): LearningBackend | undefined {
    return this.backendFor()
  }

  isEnabled(_principal: LearningPrincipal): boolean {
    return this.config.enabled && this.store !== undefined
  }

  /** Interrupted turns never reach this method from the hook; accept explicit markers too. */
  private isOffPath(input: TurnCompleteInput): boolean {
    if (input.trigger === 'scheduled' || input.trigger === 'delegated') return true
    if (input.finalText.trim() === '') return true
    const raw = input as TurnCompleteInput & { interrupted?: unknown; reason?: { kind?: unknown } }
    return raw.interrupted === true || raw.reason?.kind === 'interrupted'
  }

  /** Last curator check per principal and agent; the state record is read at most hourly. */
  private readonly curatorChecked = new Map<string, number>()

  /**
   * The curator pass for this agent when it is due (every 7 days; the first sighting only seeds the clock).
   * Runs from the turn hook, never on the chat's critical path: errors are audited, not thrown.
   */
  private async maybeCurate(input: TurnCompleteInput): Promise<void> {
    const backend = this.backend
    if (backend === undefined) return
    const now = this.clock()
    const key = `${input.principal.kind}:${input.principal.id}:${input.agent?.agentId ?? ''}`
    const last = this.curatorChecked.get(key)
    if (last !== undefined && now.getTime() - last < HOUR_MS) return
    this.curatorChecked.set(key, now.getTime())
    try {
      const model = await this.modelFor(input.model)
      await runCurator({
        backend,
        principal: input.principal,
        agent: input.agent,
        now,
        consolidate: this.config.curator.consolidate
          ? createConsolidator({ llm: () => this.runtime.resolveLlm?.(), backend, principal: input.principal, agent: input.agent, model, now, limits: this.config.limits })
          : undefined,
      })
    } catch (error) {
      if (this.store !== undefined) await this.audit(this.store, input, 'curator-error', { message: describe(error) })
    }
  }

  /** What learning runs on: this plugin's own setting, else the model for side jobs, else the chat's model. */
  private async modelFor(model: string): Promise<string> {
    return this.config.model ?? await this.runtime.resolveModel?.(model).catch(() => model) ?? model
  }

  /** Every write goes through the host's backend; the older sink services remain a fallback. */
  private async stageSkill(principal: LearningPrincipal, proposal: StageProposal, target?: AgentLearningTarget): Promise<SkillSinkResult> {
    // The last gate, whoever wrote the proposal: a refused one would be kept on disk too.
    if (holdsSecret(proposal)) throw new Error(`self-learning: ${SECRET_REFUSED}`)
    if (this.backend !== undefined) return this.backend.stage(principal, proposal, target)
    // A plugin fiber can start before the API publishes its backend. Never fall
    // back to the standalone file sink under an API host marker.
    if (this.apiMode()) throw new Error('self-learning: API host backend is not available; refusing the standalone sink')
    if (this.sink === undefined) throw new Error('self-learning: no skill sink is available')
    return this.sink.stage(principal, proposal, target)
  }

  private async stageNote(principal: LearningPrincipal, note: MemoryProposal, target: AgentLearningTarget): Promise<NoteSinkResult | undefined> {
    if (holdsSecret(note)) return { id: '', status: 'active', ok: false, message: SECRET_REFUSED }
    if (this.backend !== undefined) return this.backend.stageNote(principal, note, target)
    if (this.apiMode()) return { id: '', status: 'active', ok: false, message: 'API host backend is not available' }
    return this.sink?.stageNote(principal, note, target)
  }

  /** The principal with its agent, so the API's ledger keys records by owner + agent. */
  private scoped(principal: LearningPrincipal, agent: AgentLearningTarget | undefined): LearningPrincipal {
    return agent === undefined ? principal : { ...principal, agentId: agent.agentId }
  }

  /** Per-owner limits; the owner's reviews today and tokens this month, or why a review must not start. */
  private async limitReached(store: LearningStore, input: TurnCompleteInput): Promise<string | undefined> {
    const usage = await store.reviewUsage(this.scoped(input.principal, input.agent), this.clock())
    if (usage.reviewsToday >= this.config.limits.maxReviewsPerDay) return 'reviews-per-day'
    if (usage.tokensThisMonth >= this.config.limits.maxReviewTokensPerMonth) return 'review-tokens-per-month'
    return undefined
  }

  /** The configured per-owner limits, for the usage route. */
  limits(): { reviewsPerDay: number; reviewTokensPerMonth: number } {
    return { reviewsPerDay: this.config.limits.maxReviewsPerDay, reviewTokensPerMonth: this.config.limits.maxReviewTokensPerMonth }
  }

  /** Audit is off the critical path: a broken file cannot break a turn or hide a reviewer error. */
  private async audit(store: LearningStore, input: TurnCompleteInput, action: string, detail: unknown): Promise<void> {
    try {
      await store.appendAudit(this.scoped(input.principal, input.agent), { action, at: new Date().toISOString(), detail })
    } catch {
      // The principal's audit file is best-effort only.
    }
  }

  /** One bounded review fork; a failed run or a refused tool write never yields a staged proposal. */
  private async reviewTurn(store: LearningStore, input: TurnCompleteInput): Promise<ReviewRun> {
    const stats: ReviewAgentStats = {
      retries: 0, steps: 0, tools: [], toolErrors: [], inputTokens: 0, outputTokens: 0,
      durationMs: 0, overBudget: false, proposals: 0,
    }
    const outcome = await this.reviewTurnInner(store, input, stats)
    if (stats.retryReason !== undefined) {
      await this.audit(store, input, 'review-retry', { missing: stats.retryReason, sessionId: input.sessionId, outcome, steps: stats.steps })
    } else if (stats.steps > 1) {
      await this.audit(store, input, 'review-steps', { sessionId: input.sessionId, outcome, steps: stats.steps, tools: stats.tools })
    }
    // One line per review, including a run that learned nothing or hit a budget.
    await this.audit(store, input, 'review-decision', {
      sessionId: input.sessionId,
      trigger: input.trigger,
      outcome,
      decision: stats.decision ?? { kind: 'none', reason: 'no decision recorded' },
      retried: stats.retries > 0,
      model: stats.model,
      slices: stats.slices,
      inputChars: stats.inputChars,
      answers: stats.answers,
      chunkTypes: stats.chunkTypes,
      steps: stats.steps,
      tools: stats.tools,
      toolErrors: stats.toolErrors,
      proposals: stats.proposals,
      inputTokens: stats.inputTokens,
      outputTokens: stats.outputTokens,
      durationMs: stats.durationMs,
      overBudget: stats.overBudget,
    })
    return { outcome, retries: stats.retries, inputTokens: stats.inputTokens, outputTokens: stats.outputTokens }
  }

  /** Stage one clean or refused result; the fork may return several from one turn. */
  private async stageReviewed(
    store: LearningStore,
    input: TurnCompleteInput,
    transcript: TranscriptSlice[],
    result: ReviewedProposal,
  ): Promise<void> {
    if (result.kind === 'none') {
      if (result.quarantined !== undefined) {
        await this.audit(store, input, 'review-quarantine', {
          reasons: result.quarantined.reasons,
          sessionId: input.sessionId,
        })
        // A refusal is stored for review, never handed to a staging service as a clean skill.
        try {
          await this.stageSkill(input.principal, result.quarantined)
        } catch (error) {
          await this.audit(store, input, 'propose-error', { message: describe(error), sessionId: input.sessionId })
        }
      }
      return
    }
    if (result.kind === 'memory') {
      if (input.agent?.memory === true) {
        try {
          await this.stageNote(input.principal, result.memory, input.agent)
        } catch (error) {
          await this.audit(store, input, 'propose-error', { message: describe(error), sessionId: input.sessionId })
        }
      }
      return
    }
    const proposalInput: ProposalInput = {
      principal: input.principal,
      turns: transcript,
      loadedSkillNames: input.loadedSkillNames,
    }
    this.reviewed.set(proposalInput, result.skill)
    this.targets.set(proposalInput, input.agent)
    try {
      await this.proposeSkill(proposalInput)
    } catch (error) {
      await this.audit(store, input, 'propose-error', { message: describe(error), sessionId: input.sessionId })
    } finally {
      this.reviewed.delete(proposalInput)
      this.targets.delete(proposalInput)
    }
  }

  private async reviewTurnInner(store: LearningStore, input: TurnCompleteInput, stats: ReviewAgentStats): Promise<ReviewOutcome> {
    const warnings: string[] = []
    const transcript = boundedTranscript(input.transcript, this.config.limits.maxReviewInputChars)
    let result: Awaited<ReturnType<typeof reviewAgent>>
    try {
      const read = this.runtime.resolveReviewRead?.() ?? filesystemReviewRead(store)
      result = await reviewAgent(
        this.runtime.resolveLlm?.(), { ...input, transcript }, { ...this.config, model: await this.modelFor(input.model) }, read,
        collectingLogger(warnings), stats,
      )
    } catch (error) {
      stats.decision = { kind: 'failed', reason: describe(error) }
      await this.audit(store, input, 'review-error', { message: describe(error), sessionId: input.sessionId })
      return 'failed'
    }
    if (result === undefined) {
      stats.decision = { kind: 'failed', reason: warnings.at(-1) ?? 'review agent returned no result' }
      await this.audit(store, input, 'review-error', {
        message: warnings.at(-1) ?? 'review agent returned no result',
        sessionId: input.sessionId,
      })
      return 'failed'
    }
    stats.decision = result.proposals.length === 0
      ? { kind: 'none', reason: 'the review fork made no proposal' }
      : { kind: result.proposals.at(-1)?.kind ?? 'none' }
    stats.proposals = result.proposals.length
    for (const proposal of result.proposals) await this.stageReviewed(store, input, transcript, proposal)
    return 'decision'
  }

  /**
   * Queue turn bookkeeping per principal: a burst of completions must not share
   * one counter snapshot. Off-path turns and disabled principals stay no-ops.
   */
  async onTurnComplete(input: TurnCompleteInput): Promise<void> {
    const store = this.store
    if (!this.isEnabled(input.principal) || store === undefined) return
    await this.turnLocks(`${input.principal.kind}:${input.principal.id}`, () => this.completeTurn(store, input))
  }

  /**
   * Persist the cadence from one counter snapshot, skip off-path turns, cap
   * reviewer calls per hour and keep all reviewer work off the caller's result.
   */
  private async completeTurn(store: LearningStore, input: TurnCompleteInput): Promise<void> {
    try {
      if (this.isOffPath(input)) return

      // Exact usage in a plain profile; the API counts each load in its own skill provider.
      if (this.backend?.mode === 'file') {
        for (const [name, loads] of Object.entries(input.skillLoads ?? {})) {
          await this.backend.recordUsage(input.principal, { name, at: this.clock().toISOString(), sessionId: input.sessionId, loads }).catch(() => undefined)
        }
      }
      await this.maybeCurate(input)
      // Recall: remember this chat's words for `session_search` (best effort; only a host that needs an index).
      const lastUser = [...input.transcript].reverse().find(slice => slice.role === 'user')?.text ?? ''
      if (input.trigger === 'user' && lastUser !== '') {
        await this.backend?.indexTurn?.(input.principal, input.agent, { sessionId: input.sessionId, user: lastUser, assistant: input.finalText }).catch(() => undefined)
      }

      const scope = this.scoped(input.principal, input.agent)
      const before = await store.getCounters(scope, input.sessionId)
      const now = new Date()
      const at = now.toISOString()
      const windowAge = before.reviewWindowStart === null
        ? Number.POSITIVE_INFINITY
        : now.getTime() - Date.parse(before.reviewWindowStart)
      const windowed = Number.isFinite(windowAge) && windowAge >= 0 && windowAge < HOUR_MS
      const callsThisHour = windowed ? before.reviewCalls : 0
      const iterations = Number.isFinite(input.toolIterations) && input.toolIterations > 0
        ? Math.floor(input.toolIterations)
        : 0
      const userTurns = before.userTurns + 1
      const toolIterations = before.toolIterations + iterations
      const due = userTurns >= this.config.cadence.turns || toolIterations >= this.config.cadence.toolIterations

      let attempted = false
      let retries = 0
      let decision = false
      if (due && callsThisHour >= this.config.limits.maxReviewCallsPerHour) {
        await this.audit(store, input, 'review-cap', {
          sessionId: input.sessionId,
          userTurns,
          toolIterations,
        })
      } else if (due) {
        const limit = await this.limitReached(store, input)
        if (limit !== undefined) {
          await this.audit(store, input, 'review-limit', { limit, sessionId: input.sessionId })
        } else {
          attempted = true
          const run = await this.reviewTurn(store, input)
          decision = run.outcome === 'decision'
          retries = run.retries
          await store.recordReview(scope, { at: new Date().toISOString(), inputTokens: run.inputTokens, outputTokens: run.outputTokens, outcome: run.outcome }).catch(() => undefined)
        }
      }

      // One write from the single snapshot. A decision consumes the interval;
      // a failed attempt keeps the turn counters so the next eligible turn retries,
      // but still spends a slot in the hourly review budget.
      const update: CounterUpdate = {
        userTurns: decision ? -before.userTurns : 1,
        toolIterations: decision ? -before.toolIterations : iterations,
        ...(decision ? { lastReviewAt: at } : {}),
        ...(attempted ? { reviewCalls: callsThisHour + 1 + retries - before.reviewCalls } : {}),
        ...(attempted && !windowed ? { reviewWindowStart: at } : {}),
      }
      await store.bumpCounters(scope, update, input.sessionId)
    } catch (error) {
      await this.audit(store, input, 'turn-error', { message: describe(error), sessionId: input.sessionId })
    }
  }

  /**
   * Direct callers of the public `proposeSkill` contract have no turn result to
   * hand us, so this synthesizes a bounded review input from the ProposalInput
   * and runs exactly one reviewer pass. `sessionId` is deliberately blank: a
   * ProposalInput carries no session and provenance may not be invented.
   */
  private directTurnInput(input: ProposalInput): TurnCompleteInput {
    const transcript = boundedTranscript(input.turns, this.config.limits.maxReviewInputChars)
    const lastAssistant = [...transcript].reverse().find(slice => slice.role === 'assistant')?.text ?? ''
    return {
      principal: input.principal,
      sessionId: '',
      finalText: lastAssistant,
      transcript,
      userTurn: 0,
      toolIterations: 0,
      loadedSkillNames: input.loadedSkillNames,
      model: this.config.model ?? '',
      trigger: 'user',
    }
  }

  /** The public seam's standalone path: review, validate, stage, never activate. */
  private async reviewAndPropose(input: ProposalInput): Promise<SkillProposal | undefined> {
    const store = this.store
    if (store === undefined || !this.isEnabled(input.principal)) return undefined
    const turn = this.directTurnInput(input)
    const warnings: string[] = []
    let result: ReviewedProposal | undefined
    try {
      result = await review(this.runtime.resolveLlm?.(), turn, { ...this.config, model: await this.modelFor(turn.model) }, collectingLogger(warnings))
    } catch (error) {
      await this.audit(store, turn, 'review-error', { message: describe(error) })
      return undefined
    }
    if (result === undefined) {
      await this.audit(store, turn, 'review-error', { message: warnings.at(-1) ?? 'reviewer returned no result' })
      return undefined
    }
    if (result.kind === 'none') {
      if (result.quarantined !== undefined) {
        await this.audit(store, turn, 'review-quarantine', { reasons: result.quarantined.reasons })
        try {
          await this.stageSkill(input.principal, result.quarantined)
        } catch (error) {
          await this.audit(store, turn, 'propose-error', { message: describe(error) })
        }
      }
      return undefined
    }
    if (result.kind === 'memory') return undefined
    try {
      await this.stageSkill(input.principal, result.skill)
      return result.skill
    } catch (error) {
      await this.audit(store, turn, 'propose-error', { message: describe(error) })
      return undefined
    }
  }

  /**
   * Stage the reviewed skill through the optional sink; never activate it.
   * The turn path supplies its already-reviewed proposal through `reviewed`
   * (no second reviewer call); a direct public call gets a standalone review.
   */
  async proposeSkill(input: ProposalInput): Promise<SkillProposal | undefined> {
    const staged = this.reviewed.get(input)
    if (staged === undefined) return this.reviewAndPropose(input)
    this.reviewed.delete(input)
    if (this.sink === undefined && this.backend === undefined) return 'name' in staged ? staged : undefined
    await this.stageSkill(input.principal, staged, this.targets.get(input))
    return 'name' in staged ? staged : undefined
  }

  /** Phase 2 no-op: memory proposals are not generated yet; the contract is already fixed. */
  async proposeMemory(_input: ProposalInput): Promise<MemoryProposal | undefined> {
    return undefined
  }

  /** Phase 2 no-op: no memory proposal is ever applied yet. */
  async applyMemoryProposal(_id: string, _principal: LearningPrincipal): Promise<void> {}

  /**
   * Record a host-sink refusal as a rejected proposal in the principal's store.
   * The reason is audit context only; a broken audit file cannot fail the recording.
   * @throws when the plugin is disabled and has no store.
   */
  async recordRejected(principal: LearningPrincipal, proposal: SkillProposal, reason: string): Promise<SkillSinkResult> {
    // A standalone profile records through its file backend; an API host keeps
    // the Task 1 filesystem proposal history, so its behaviour is unchanged.
    if (this.backend?.mode === 'file') return this.backend.reject(principal, proposal, reason)
    const store = this.store
    if (store === undefined) throw new Error('self-learning: cannot record a rejected proposal while disabled')
    const location = `rejected:${proposal.name}`
    const row = await store.insertProposal(principal, proposal, { status: 'rejected', location })
    await store.appendAudit(principal, { action: 'proposal-rejected', at: new Date().toISOString(), detail: { proposalId: row.id, reason } }).catch(() => undefined)
    return { id: row.id, location: row.location ?? location }
  }

  /**
   * `/learn`: check and stage one skill the agent wrote from a source the user named. The same
   * validation, injection scan, lint and quarantine as the review fork's `propose_skill`; the
   * host's backend decides whether it waits for the owner.
   */
  async learnSkill(input: LearnSkillInput): Promise<LearnSkillResult> {
    const store = this.store
    if (store === undefined || !this.isEnabled(input.principal)) return { ok: false, message: 'self-learning is switched off' }
    const check = checkLearnArgs(input.args, learnProvenance({ model: this.config.model ?? input.model ?? '', sessionId: input.sessionId }), this.config.limits)
    const turn = { principal: input.principal, sessionId: input.sessionId } as TurnCompleteInput
    if (!check.ok) {
      if (check.quarantine !== undefined && check.proposal !== undefined) {
        await this.audit(store, turn, 'learn-quarantine', { reasons: check.quarantine, sessionId: input.sessionId })
        try {
          await this.stageSkill(input.principal, { proposal: check.proposal, reasons: check.quarantine }, input.agent)
        } catch (error) {
          await this.audit(store, turn, 'propose-error', { message: describe(error), sessionId: input.sessionId })
        }
      }
      return { ok: false, message: check.error }
    }
    let proposal = check.proposal
    const existing = await this.backend?.viewSkill(input.principal, input.agent, proposal.name)
    if (proposal.patch !== undefined) {
      if (existing === undefined) return { ok: false, message: `no learned skill named "${proposal.name}" to update; call again without update_existing` }
      if (existing.locked) return { ok: false, message: `learned skill "${proposal.name}" is locked; the owner must unlock it first` }
      if (existing.pendingPatch !== undefined) return { ok: false, message: `learned skill "${proposal.name}" already has a pending correction; the owner must review it first` }
      proposal = { ...proposal, description: existing.description }
    } else if (existing !== undefined) {
      return { ok: false, message: `a learned skill named "${proposal.name}" already exists; call again with update_existing true and the complete corrected body, or pick another name` }
    }
    try {
      await this.stageSkill(input.principal, proposal, input.agent)
    } catch (error) {
      await this.audit(store, turn, 'propose-error', { message: describe(error), sessionId: input.sessionId })
      return { ok: false, message: describe(error) }
    }
    await this.audit(store, turn, 'learn', { name: proposal.name, patch: proposal.patch !== undefined, sessionId: input.sessionId })
    return { ok: true, message: input.agent?.autoApprove === false ? 'Saved for the owner to review; it is used once approved.' : 'Saved.' }
  }

  /** Phase 3 no-op: no curator pass runs yet; the caller still gets an empty, principal-scoped report. */
  async curate(principal: LearningPrincipal): Promise<CurationReport> {
    return { principalId: principal.id, stale: 0, archived: 0, quarantined: 0 }
  }

  /** The backend reads the host's own memory; hosts without one keep the empty Task 1 snapshot. */
  async memorySnapshot(principal: LearningPrincipal): Promise<MemorySnapshot> {
    if (this.backend !== undefined) return this.backend.memorySnapshot(principal)
    return { version: 0, user: '', agent: '' }
  }
}

/** An API host provides its owner-scoped backend; a plain DSH profile never does. */
function hostedBackend(ctx: Context): LearningBackend | undefined {
  try {
    const get = ctx.get as ((name: string, strict?: boolean) => unknown) | undefined
    const value = get?.call(ctx, 'learningBackend', false)
    if (value !== null && typeof value === 'object' && (value as { mode?: unknown }).mode === 'agentry') {
      return value as LearningBackend
    }
  } catch {
    // An unregistered service must not break a standalone boot.
  }
  return undefined
}

/** Resolve and validate configuration before providing the service: invalid config fails plugin apply. */
export function apply(ctx: Context, config: RawConfig = {}): () => void {
  const resolved = resolveConfig(config)
  const store = resolved.enabled ? openLearningStore(resolved.memoryDir) : undefined
  const slot = store === undefined || typeof ctx.inject !== 'function' || ctx.fiber === undefined
    ? undefined
    : AuxiliaryModel.bindSlot(ctx, {
      id: 'self-learning', defaultModel: 'auxiliary', defaultEffort: 'inherit', notice: 'history',
      label: { en: 'Learning', zh: '学习', ja: '学習', de: 'Lernen', es: 'Aprendizaje', fr: 'Apprentissage', pt: 'Aprendizagem', ru: 'Обучение' },
    }, 'builtin')
  const runtime: SelfLearningRuntime = {
    ...(slot === undefined ? {} : {
      resolveModel: async (own) => {
        const slash = own.indexOf('/')
        const { route } = await slot.resolve(slash > 0 ? { provider: own.slice(0, slash), model: own.slice(slash + 1) } : undefined)
        return `${route.provider}/${route.model}`
      },
    }),
    resolveLlm: () => {
      try {
        const get = ctx.get as ((name: string, strict?: boolean) => unknown) | undefined
        const provided = get?.call(ctx, 'llm', false)
        if (provided !== undefined && provided !== null) return provided
        return (ctx as { llm?: unknown }).llm
      } catch {
        return undefined
      }
    },
    resolveReviewRead: () => {
      try {
        const get = ctx.get as ((name: string, strict?: boolean) => unknown) | undefined
        const provided = get?.call(ctx, 'learningReviewRead', false)
        return provided === undefined || provided === null ? undefined : provided as LearningReviewRead
      } catch {
        return undefined
      }
    },
  }
  const apiMode = (): boolean => isApiHost(ctx)
  const sink = store === undefined || apiMode() ? undefined : createSkillSink(ctx, store)
  const fileBackend = store === undefined
    ? undefined
    : createFileLearningBackend({ store, skillsDir: resolved.skillsDir, review: resolved.review })
  const backendFor = (): LearningBackend | undefined =>
    hostedBackend(ctx) ?? (apiMode() ? undefined : fileBackend)
  const hostedStore = (): LearningStore | undefined => {
    try {
      const value = (ctx.get as ((name: string, strict?: boolean) => unknown) | undefined)?.call(ctx, 'learningStore', false)
      return value === null || value === undefined ? undefined : value as LearningStore
    } catch {
      return undefined
    }
  }
  const service: SelfLearningService = new SelfLearning(resolved, store, runtime, sink, backendFor, apiMode, hostedStore)
  const disposeService = ctx.provide('selfLearning', service)
  const disposeHook = store === undefined ? () => {} : registerTurnHook(ctx, service, resolved, () => hostedStore() ?? store)
  const disposeStandalone = fileBackend === undefined
    ? () => {}
    : registerStandalone(ctx, resolved, fileBackend, { kind: 'profile', id: resolved.profileId }, () => !apiMode() && hostedBackend(ctx) === undefined, input => service.learnSkill(input))
  return () => {
    disposeStandalone()
    disposeHook()
    disposeService()
  }
}

const plugin: typeof apply & { name: string; apply: typeof apply } = Object.assign(apply, { apply })
Object.defineProperty(plugin, 'name', { value: name, configurable: true })
export default plugin
