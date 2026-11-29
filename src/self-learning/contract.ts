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

export interface LearningPrincipal {
  kind: 'owner' | 'profile'
  id: string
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
  model: string
  trigger: 'user' | 'scheduled' | 'delegated'
  /** Set by an API host for a saved agent that learns; leaves the reviewer without notes when absent. */
  agent?: AgentLearningTarget
}

export interface SkillProposal {
  name: string
  description: string
  body: string
  /** Phase 3: this clean proposal replaces the named learned skill; the owner still reviews it. */
  patch?: { name: string; reason: string }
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

export interface SelfLearningService {
  readonly version: 1
  isEnabled(principal: LearningPrincipal): boolean
  onTurnComplete(input: TurnCompleteInput): Promise<void>
  memorySnapshot(principal: LearningPrincipal): Promise<MemorySnapshot>
  proposeSkill(input: ProposalInput): Promise<SkillProposal | undefined>
  proposeMemory(input: ProposalInput): Promise<MemoryProposal | undefined>
  applyMemoryProposal(id: string, principal: LearningPrincipal): Promise<void>
  curate(principal: LearningPrincipal): Promise<CurationReport>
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
