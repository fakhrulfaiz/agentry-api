/** Shared types of the usage ledger, spending limits and Problems. Times are unix seconds. */

import type { OwnerId } from '../auth/authenticator.ts'

/** Where a recorded turn came from. `learning` and `subagent` are reserved: nothing writes them yet. `workflow` is a model step with no chat. */
export type UsageSource = 'chat' | 'bot' | 'schedule' | 'learning' | 'subagent' | 'workflow'

/** One finished turn. Unique per (owner, session, turn). */
export interface UsageEventRow {
  id: string
  owner: OwnerId
  at: number
  sessionId: string
  turnId: string
  agentId: string | null
  botId: string | null
  model: string
  provider: string
  inputTokens: number
  cachedTokens: number
  outputTokens: number
  reasoningTokens: number
  /** USD at write time, or `null` when the model had no price. */
  costUsd: number | null
  source: UsageSource
}

/** The owner's spending limits (`null` = none). */
export interface UsageLimits {
  daily_usd: number | null
  monthly_usd: number | null
  per_bot: Record<string, { daily_usd: number | null }>
  per_agent: Record<string, { daily_usd: number | null }>
  warn_at: number
}

/** Limits plus the warnings already raised (`<scope>:<period>` keys). */
export interface UsageSettings {
  limits: UsageLimits
  warned: Record<string, true>
}

/** An owner's price for one model, USD per million tokens. */
export interface PriceOverride {
  model: string
  provider: string
  input: number | null
  output: number | null
  cachedInput: number | null
}

export type ProblemKind = 'turn_failed' | 'stalled' | 'waiting_long' | 'schedule_failed' | 'limit_reached' | 'limit_warning' | 'learning_failed'

/** A thing that needs the owner's attention. One open row per (owner, kind, key). */
export interface ProblemRow {
  id: string
  owner: OwnerId
  kind: ProblemKind
  /** Dedupe key among open problems of one kind (session id, task id or a limit period). */
  key: string
  createdAt: number
  sessionId: string | null
  agentId: string | null
  botId: string | null
  taskId: string | null
  title: string
  detail: string
  /** Internal: what Retry needs (`retry_text`). Never on the wire. */
  data: { retry_text?: string } | null
  dismissedAt: number | null
  resolvedAt: number | null
}

/** Fields of a problem the caller chooses. */
export type ProblemInput = Pick<ProblemRow, 'kind' | 'key' | 'title' | 'detail'> & Partial<Pick<ProblemRow, 'sessionId' | 'agentId' | 'botId' | 'taskId' | 'data'>>

/** Which open problems a resolve call closes (every given field must match). */
export interface ProblemMatch {
  kinds?: readonly ProblemKind[]
  key?: string
  sessionId?: string
  taskId?: string
}
