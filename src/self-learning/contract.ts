/**
 * Shared vocabulary of the self-learning plugin. Deliberately free of `@agentry/api`
 * types so the plugin also loads in a plain DSH profile.
 */

/** Service name an API host provides so a native plugin can tell it from a plain DSH profile. */
export const SELF_LEARNING_API_HOST = 'agentrySelfLearningApi'

/** Presence marker only: it carries no identity, sink, proposal data or activation path. */
export interface SelfLearningApiHost {
  readonly version: 1
  /** In an API host, every proposal must come from the adapter's owner identity and sink. */
  readonly requiresAdapter: true
}

import type { SessionSearchSource } from './recall.ts'

export interface LearningPrincipal {
  kind: 'owner' | 'profile'
  id: string
  /**
   * The saved agent a record belongs to. Only the Agentry host sets it (counters, audit and refusals are
   * kept per owner and agent); a plain profile has no agents and leaves it out.
   */
  agentId?: string
}

export interface LearningIdentity {
  principalFor(session: unknown): LearningPrincipal | Promise<LearningPrincipal>
}

export interface SkillSinkResult {
  id: string
  location: string
}

/**
 * The saved agent a turn belongs to, when the host learns per agent (the Agentry API).
 * Present only for an agent with learning switched on; a plain DSH profile never has one.
 */
export interface AgentLearningTarget {
  agentId: string
  /** The agent also keeps notes about the user and their work. */
  memory: boolean
  /** Clean proposals are stored active instead of waiting for the owner. */
  autoApprove: boolean
}

/** Which agent, if any, a session belongs to and what it may learn. Absent target: skip the turn. */
export interface LearningAgents {
  targetFor(session: unknown): Promise<AgentLearningTarget | undefined>
}

export interface LearningSkillSink {
  stage(principal: LearningPrincipal, proposal: SkillProposal, target?: AgentLearningTarget): Promise<SkillSinkResult>
}

export interface NoteSinkResult {
  id: string
  status: 'pending_review' | 'active'
  /** A refused note has `ok: false` and the reason the model should read. */
  ok?: boolean
  message?: string
}

/** Where a host keeps the notes an agent proposes. Never called for a quarantined note. */
export interface LearningNoteSink {
  stage(principal: LearningPrincipal, proposal: MemoryProposal, target: AgentLearningTarget): Promise<NoteSinkResult | undefined>
}

export interface TranscriptSlice {
  role: 'user' | 'assistant' | 'tool'
  text: string
}

export interface TurnCompleteInput {
  principal: LearningPrincipal
  sessionId: string
  finalText: string
  transcript: readonly TranscriptSlice[]
  userTurn: number
  toolIterations: number
  loadedSkillNames: readonly string[]
  /** Times each skill was loaded in this session so far (a `/name` invocation or a `skill` tool call). */
  skillLoads?: Readonly<Record<string, number>>
  model: string
  trigger: 'user' | 'scheduled' | 'delegated'
  /** Set by an API host for a saved agent that learns; leaves the reviewer without notes when absent. */
  agent?: AgentLearningTarget
}

/** A text file beside `SKILL.md`: `references/<name>.md` or `templates/<name>`. */
export interface SupportFile {
  path: string
  content: string
}

export interface SkillProposal {
  name: string
  description: string
  body: string
  /** Support files of a new skill (a patch changes the body only). */
  files?: SupportFile[]
  /** Phase 3: this clean proposal replaces the named learned skill; the owner still reviews it. */
  patch?: { name: string; reason: string }
  /** Phase 3 curator: approving this skill archives these learned skills (a merge); reviewed like any proposal. */
  merge?: { archives: string[]; reason: string }
  provenance: { sessionId: string; model: string; at: string; trigger: TurnCompleteInput['trigger'] }
}

export interface MemoryProposal {
  /** `user`: a fact about the person; `work`: a fact about their work and environment. */
  kind: 'user' | 'work'
  content: string
  /** Phase 3: `replace` targets an existing note id; `remove` needs only that id. Default `add`. */
  action?: 'add' | 'replace' | 'remove'
  id?: string
  provenance: SkillProposal['provenance']
}

/** Read-only catalog the review fork may inspect; a host scopes it to one owner and agent. */
export interface LearningReviewRead {
  /** Past-chat search for the review fork; scoped by the host to one owner and agent. */
  recall?: SessionSearchSource
  list(principal: LearningPrincipal, agent: AgentLearningTarget | undefined): Promise<{
    skills: Array<{ name: string; description: string; status: string; usedCount: number }>
    notes: Array<{ id?: string; kind: string; content: string; status: string }>
  }>
  viewSkill(principal: LearningPrincipal, agent: AgentLearningTarget | undefined, name: string): Promise<{
    name: string
    description: string
    body: string
    /** Phase 3: the review fork must not patch a locked skill. */
    locked?: boolean
    /** Phase 3: a second patch waits until the owner reviews the first one. */
    pendingPatch?: { body: string; reason: string; created_at: number }
  } | undefined>
}

/** Refused content is kept for a human only; it is never staged or activated. */
export interface QuarantineRecord {
  proposal: SkillProposal | MemoryProposal
  reasons: readonly string[]
}

/** What may reach a backend: a clean proposal or a refusal that stays quarantined. */
export type StageProposal =
  | SkillProposal
  | QuarantineRecord
  | { quarantined: QuarantineRecord }
  | { kind: 'none'; reason: string; quarantined: QuarantineRecord }

/** A note in either host, including pending replacements and removals. */
export interface LearningNoteRecord {
  id: string
  kind: 'user' | 'work'
  content: string
  status: 'active' | 'pending' | 'pending_review' | 'pending_removal' | 'rejected'
  replaces?: string | undefined
  createdAt: string
  updatedAt: string
}

/** One learned skill as the review fork sees it. */
export interface LearningSkillSummary {
  name: string
  description: string
  status: 'active' | 'pending' | 'pending_review'
  usedCount: number
  locked: boolean
  pinned: boolean
  pendingPatch?: { body: string; reason: string; created_at: number }
  location?: string
}

export interface LearningSkillView extends LearningSkillSummary {
  body: string
}

/** Learned-skill lifecycle: the curator moves a skill `active` -> `stale` -> `archived`. */
export type SkillLifecycle = 'active' | 'stale' | 'archived'

/** One learned skill with what the curator needs, archived ones included. */
export interface LearnedSkillInfo {
  name: string
  description: string
  status: 'active' | 'pending' | 'pending_review'
  usedCount: number
  pinned: boolean
  lifecycle: SkillLifecycle
  /** ISO time of the last load; absent when never loaded. */
  lastUsedAt?: string
  createdAt: string
}

export interface CuratorState {
  /** ISO time of the last curator pass (or of the first observation, which seeds it). */
  lastRunAt?: string
  /** Merge proposals made so far. */
  proposals: number
}

export interface SkillVersionView {
  id: string
  version: number
  body: string
  description: string
  source: 'learned' | 'edited' | 'rollback'
  createdAt: string
}

/**
 * The one storage surface the plugin uses. The file backend is Hermes-shaped;
 * the Agentry backend is owner+agent scoped. Neither leaks into the other.
 */
export interface LearningBackend {
  readonly mode: 'file' | 'agentry'
  list(principal: LearningPrincipal, agent: AgentLearningTarget | undefined): Promise<{
    skills: Array<Pick<LearningSkillSummary, 'name' | 'description' | 'status' | 'usedCount'>>
    notes: Array<{ id?: string; kind: string; content: string; status: string }>
  }>
  viewSkill(principal: LearningPrincipal, agent: AgentLearningTarget | undefined, name: string): Promise<LearningSkillView | undefined>
  stage(principal: LearningPrincipal, proposal: StageProposal, target?: AgentLearningTarget): Promise<SkillSinkResult>
  stageNote(principal: LearningPrincipal, note: MemoryProposal, target: AgentLearningTarget): Promise<NoteSinkResult | undefined>
  reject(principal: LearningPrincipal, proposal: SkillProposal, reason: string): Promise<SkillSinkResult>
  approvePatch(principal: LearningPrincipal, agent: AgentLearningTarget, name: string, body?: string): Promise<LearningSkillView | undefined>
  rejectPatch(principal: LearningPrincipal, agent: AgentLearningTarget, name: string): Promise<boolean>
  listVersions(principal: LearningPrincipal, agent: AgentLearningTarget, name: string): Promise<SkillVersionView[]>
  rollback(principal: LearningPrincipal, agent: AgentLearningTarget, name: string, version: number): Promise<LearningSkillView | undefined>
  setFlags(principal: LearningPrincipal, agent: AgentLearningTarget, name: string, flags: { locked?: boolean; pinned?: boolean }): Promise<LearningSkillView | undefined>
  listNotes(principal: LearningPrincipal, agent: AgentLearningTarget | undefined): Promise<LearningNoteRecord[]>
  /**
   * A learned skill was loaded. Hosts that count loads themselves (the API's skill provider) ignore this.
   * `loads` is the total of load events seen so far in `sessionId`; a backend counts only the increase.
   */
  recordUsage(principal: LearningPrincipal, entry: { name: string; at: string; proposalId?: string; success?: boolean; sessionId?: string; loads?: number }): Promise<void>
  /** Every learned skill of this principal (agent), archived ones included. */
  listLearned(principal: LearningPrincipal, agent: AgentLearningTarget | undefined): Promise<LearnedSkillInfo[]>
  /** Move a learned skill along its lifecycle; `archived` takes it out of use, `active` restores it. False when unknown. */
  setLifecycle(principal: LearningPrincipal, agent: AgentLearningTarget | undefined, name: string, lifecycle: SkillLifecycle, at: Date): Promise<boolean>
  getCurator(principal: LearningPrincipal, agent: AgentLearningTarget | undefined): Promise<CuratorState>
  putCurator(principal: LearningPrincipal, agent: AgentLearningTarget | undefined, state: CuratorState): Promise<void>
  memorySnapshot(principal: LearningPrincipal): Promise<MemorySnapshot>
  /** Recall over past sessions (`session_search`); absent when the host has none. */
  readonly recall?: SessionSearchSource
  /** Index one finished turn for recall. Hosts that search their own session store do not need it. */
  indexTurn?(principal: LearningPrincipal, agent: AgentLearningTarget | undefined, turn: { sessionId: string; user: string; assistant: string }): Promise<void>
  /** Standalone review queue behind `/learning`; the file backend implements these. */
  approvePending?(principal: LearningPrincipal, id: string): Promise<boolean>
  rejectPending?(principal: LearningPrincipal, id: string): Promise<boolean>
}

export type Proposal =
  | { kind: 'skill'; skill: SkillProposal }
  | { kind: 'memory'; memory: MemoryProposal }
  | { kind: 'none'; reason: string }

export interface MemorySnapshot {
  version: number
  user: string
  agent: string
}

export interface CurationReport {
  principalId: string
  stale: number
  archived: number
  quarantined: number
}

export interface ProposalInput {
  principal: LearningPrincipal
  turns: readonly TranscriptSlice[]
  loadedSkillNames: readonly string[]
}

/** One `learn_skill` call: the arguments the model gave, checked and staged by the service. */
export interface LearnSkillInput {
  principal: LearningPrincipal
  agent?: AgentLearningTarget | undefined
  sessionId: string
  model?: string | undefined
  args: Record<string, unknown>
}

export interface LearnSkillResult {
  ok: boolean
  /** What the model reads: what was saved, or what to fix. */
  message: string
}

export interface SelfLearningService {
  readonly version: 1
  isEnabled(principal: LearningPrincipal): boolean
  onTurnComplete(input: TurnCompleteInput): Promise<void>
  memorySnapshot(principal: LearningPrincipal): Promise<MemorySnapshot>
  proposeSkill(input: ProposalInput): Promise<SkillProposal | undefined>
  proposeMemory(input: ProposalInput): Promise<MemoryProposal | undefined>
  applyMemoryProposal(id: string, principal: LearningPrincipal): Promise<void>
  curate(principal: LearningPrincipal): Promise<CurationReport>
  /** The per-owner review limits in force. */
  limits(): { reviewsPerDay: number; reviewTokensPerMonth: number }
  /** `/learn`: validate, scan and stage one skill the agent wrote from a source; never active without the host's own rule. */
  learnSkill(input: LearnSkillInput): Promise<LearnSkillResult>
  /** Record a proposal a host sink refused (for example, a duplicate skill name). */
  recordRejected(principal: LearningPrincipal, proposal: SkillProposal, reason: string): Promise<SkillSinkResult>
}

/** Invalid plugin configuration; thrown from `apply` so boot fails loudly. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}
