import type { Context } from '@deepseek-ai/cordis'
import { resolveConfig, type RawConfig, type ResolvedConfig } from './self-learning/config.ts'
import { openLearningStore, type LearningStore } from './self-learning/store.ts'
import { registerTurnHook } from './self-learning/session.ts'
import type {
  CurationReport,
  LearningPrincipal,
  MemoryProposal,
  MemorySnapshot,
  ProposalInput,
  SelfLearningService,
  SkillProposal,
  TurnCompleteInput,
} from './self-learning/contract.ts'

export const name = 'self-learning'

/** Backwards-compatible name for the pre-resolution config shape from Task 1. */
export type SelfLearningConfig = RawConfig

class SelfLearning implements SelfLearningService {
  readonly version = 1 as const

  /** Undefined while disabled: no memory directory is created in that case. */
  readonly store: LearningStore | undefined

  constructor(private readonly config: ResolvedConfig, store?: LearningStore) {
    this.store = store
  }

  isEnabled(_principal: LearningPrincipal): boolean {
    return this.config.enabled
  }

  /** Phase 1: the turn hook and reviewer are wired in later tasks; no work happens here yet. */
  async onTurnComplete(_input: TurnCompleteInput): Promise<void> {}

  /** Phase 1: no reviewer call is made yet. */
  async proposeSkill(_input: ProposalInput): Promise<SkillProposal | undefined> {
    return undefined
  }

  /** Phase 2 no-op: memory proposals are not generated yet; the contract is already fixed. */
  async proposeMemory(_input: ProposalInput): Promise<MemoryProposal | undefined> {
    return undefined
  }

  /** Phase 2 no-op: no memory proposal is ever applied yet. */
  async applyMemoryProposal(_id: string, _principal: LearningPrincipal): Promise<void> {}

  /** Phase 3 no-op: no curator pass runs yet; the caller still gets an empty, principal-scoped report. */
  async curate(principal: LearningPrincipal): Promise<CurationReport> {
    return { principalId: principal.id, stale: 0, archived: 0, quarantined: 0 }
  }

  /** Phase 2 no-op: no memory files are read yet; the snapshot is empty for every principal. */
  async memorySnapshot(_principal: LearningPrincipal): Promise<MemorySnapshot> {
    return { version: 0, user: '', agent: '' }
  }
}

/** Resolve and validate configuration before providing the service: invalid config fails plugin apply. */
export function apply(ctx: Context, config: RawConfig = {}): () => void {
  const resolved = resolveConfig(config)
  const store = resolved.enabled ? openLearningStore(resolved.memoryDir) : undefined
  const service: SelfLearningService = new SelfLearning(resolved, store)
  const disposeService = ctx.provide('selfLearning', service)
  const disposeHook = store === undefined ? () => {} : registerTurnHook(ctx, service, resolved, store)
  return () => {
    disposeHook()
    disposeService()
  }
}

const plugin: typeof apply & { name: string; apply: typeof apply } = Object.assign(apply, { apply })
Object.defineProperty(plugin, 'name', { value: name, configurable: true })
export default plugin
