/** Plugin configuration: the values in `cordis.patch.yml`, all optional before resolution. */
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { ConfigError } from './contract.ts'

/** Hard ceilings; a deployment cannot raise these through config. */
export const MAX_MEMORY_CHARS = 8000
export const MAX_REVIEW_INPUT_CHARS = 60000
export const MAX_REVIEW_CALLS_PER_HOUR = 1000

export interface RawConfig {
  enabled?: boolean | undefined
  profileId?: string | undefined
  memoryDir?: string | undefined
  /** Standalone only: keep clean proposals pending for a human instead of writing them at once. */
  review?: boolean | undefined
  /** Standalone only: where real DSH skills live; defaults to `$DSH_HOME/skills`. */
  skillsDir?: string | undefined
  model?: string | undefined
  /** Curator: the stale/archive pass always runs; the model-written merge proposals are off unless asked for. */
  curator?: { consolidate?: boolean | undefined } | undefined
  cadence?: {
    turns?: number | undefined
    toolIterations?: number | undefined
  } | undefined
  limits?: {
    maxCharsPerMemory?: number | undefined
    maxUserChars?: number | undefined
    maxReviewInputChars?: number | undefined
    maxReviewCallsPerHour?: number | undefined
    /** Per owner, all agents together: reviews started per UTC day. Env `AGENTRY_LEARNING_MAX_REVIEWS_PER_DAY`. */
    maxReviewsPerDay?: number | undefined
    /** Per owner, all agents together: review tokens (input + output) per UTC month. Env `AGENTRY_LEARNING_MAX_REVIEW_TOKENS_PER_MONTH`. */
    maxReviewTokensPerMonth?: number | undefined
  } | undefined
}

export interface ResolvedConfig {
  enabled: boolean
  profileId: string
  memoryDir: string
  review: boolean
  skillsDir: string
  model: string | undefined
  curator: { consolidate: boolean }
  cadence: {
    turns: number
    toolIterations: number
  }
  limits: {
    maxCharsPerMemory: number
    maxUserChars: number
    maxReviewInputChars: number
    maxReviewCallsPerHour: number
    maxReviewsPerDay: number
    maxReviewTokensPerMonth: number
  }
}

const DEFAULT_MEMORY_DIR = join(homedir(), '.dsh', 'agentry-self-learning')
const DEFAULT_CADENCE = { turns: 10, toolIterations: 10 }
const DEFAULT_LIMITS = {
  maxCharsPerMemory: 2200,
  maxUserChars: 1375,
  maxReviewInputChars: 24000,
  maxReviewCallsPerHour: 30,
  maxReviewsPerDay: 200,
  maxReviewTokensPerMonth: 5_000_000,
}

/** A positive integer from the environment, or `undefined` when unset; anything else fails boot with a named error. */
function envInteger(name: string): number | undefined {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) throw new ConfigError(`${name} must be a positive integer`)
  return value
}

/** DSH's own skill root; learned skills must land here to be discovered by the harness. */
function defaultSkillsDir(): string {
  const configured = process.env['DSH_HOME']?.trim()
  return join(configured === undefined || configured === '' ? join(homedir(), '.dsh') : configured, 'skills')
}

function blank(value: string | undefined): boolean {
  return value === undefined || value.trim() === ''
}

function positiveInteger(value: number | undefined, field: string, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value <= 0) {
    throw new ConfigError(`self-learning.${field} must be a positive integer`)
  }
  return value
}

function limited(value: number | undefined, field: string, fallback: number, ceiling: number): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value <= 0) {
    throw new ConfigError(`self-learning.${field} must be a positive integer`)
  }
  return Math.min(value, ceiling)
}

/** Validate profile config and fill in the documented defaults. Disabled configs need no directory. */
export function resolveConfig(raw: RawConfig): ResolvedConfig {
  const enabled = raw.enabled === true
  let memoryDir = DEFAULT_MEMORY_DIR
  if (!blank(raw.memoryDir)) memoryDir = raw.memoryDir as string
  else if (enabled) throw new ConfigError('self-learning.memoryDir is required when enabled')
  const model = blank(raw.model) ? undefined : raw.model as string

  return {
    enabled,
    profileId: blank(raw.profileId) ? 'local' : raw.profileId as string,
    memoryDir,
    review: raw.review === true,
    skillsDir: blank(raw.skillsDir) ? defaultSkillsDir() : resolve(raw.skillsDir as string),
    model,
    curator: { consolidate: raw.curator?.consolidate === true },
    cadence: {
      turns: positiveInteger(raw.cadence?.turns, 'cadence.turns', DEFAULT_CADENCE.turns),
      toolIterations: positiveInteger(raw.cadence?.toolIterations, 'cadence.toolIterations', DEFAULT_CADENCE.toolIterations),
    },
    limits: {
      maxCharsPerMemory: limited(raw.limits?.maxCharsPerMemory, 'limits.maxCharsPerMemory', DEFAULT_LIMITS.maxCharsPerMemory, MAX_MEMORY_CHARS),
      maxUserChars: limited(raw.limits?.maxUserChars, 'limits.maxUserChars', DEFAULT_LIMITS.maxUserChars, MAX_MEMORY_CHARS),
      maxReviewInputChars: limited(raw.limits?.maxReviewInputChars, 'limits.maxReviewInputChars', DEFAULT_LIMITS.maxReviewInputChars, MAX_REVIEW_INPUT_CHARS),
      maxReviewCallsPerHour: limited(raw.limits?.maxReviewCallsPerHour, 'limits.maxReviewCallsPerHour', DEFAULT_LIMITS.maxReviewCallsPerHour, MAX_REVIEW_CALLS_PER_HOUR),
      // The environment wins over the file so an operator can change a limit without editing the patch file.
      maxReviewsPerDay: positiveInteger(envInteger('AGENTRY_LEARNING_MAX_REVIEWS_PER_DAY') ?? raw.limits?.maxReviewsPerDay, 'limits.maxReviewsPerDay', DEFAULT_LIMITS.maxReviewsPerDay),
      maxReviewTokensPerMonth: positiveInteger(envInteger('AGENTRY_LEARNING_MAX_REVIEW_TOKENS_PER_MONTH') ?? raw.limits?.maxReviewTokensPerMonth, 'limits.maxReviewTokensPerMonth', DEFAULT_LIMITS.maxReviewTokensPerMonth),
    },
  }
}
