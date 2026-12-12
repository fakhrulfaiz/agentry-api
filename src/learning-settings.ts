/**
 * Per-agent learning settings (`agent.learning`) and the limits of what an
 * agent may keep. Learning is opt-in on each saved agent; the server switch
 * `AGENTRY_SELF_LEARNING_ENABLED` only makes it available.
 */

import type { OAIAgent } from './types.ts'

/** What a saved agent learns, and how its proposals are treated. */
export interface AgentLearning {
  /** Review finished chats and propose skills (and notes, with `memory`). */
  enabled: boolean
  /** Also keep notes about the user and their work, and tell new chats about them. */
  memory: boolean
  /** Activate clean proposals without asking the owner first. */
  auto_approve: boolean
}

/**
 * Most characters in an agent's notes of one kind, active ones together; a single note may use all of it.
 * The defaults of Hermes' memory store (`memory_tool_store.py`, MIT): `user` 1,375 and `work` 2,200.
 */
export const NOTE_LIMITS = { user: 1_375, work: 2_200 } as const

export type NoteKind = keyof typeof NOTE_LIMITS

/** `1,310/1,375`: how much of a kind's total is used. */
export function usageText(used: number, kind: NoteKind): string {
  return `${used.toLocaleString('en-US')}/${NOTE_LIMITS[kind].toLocaleString('en-US')}`
}

const KEYS = ['enabled', 'memory', 'auto_approve'] as const

/** @returns an error message when `learning` is present but not `{ enabled, memory, auto_approve }` booleans (or null). */
export function validateLearningField(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) return 'learning must be an object or null'
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!(KEYS as readonly string[]).includes(key)) return `learning.${key} is not a setting`
  }
  for (const key of KEYS) {
    if (record[key] !== undefined && typeof record[key] !== 'boolean') return `learning.${key} must be a boolean`
  }
  return undefined
}

/** The settings with every key present; absent keys are off. `null` and `undefined` turn everything off. */
export function normalizeLearning(value: Partial<AgentLearning> | null | undefined): AgentLearning {
  return { enabled: value?.enabled === true, memory: value?.memory === true, auto_approve: value?.auto_approve === true }
}

/** The agent's settings; an agent saved before learning existed has everything off. */
export function learningOf(agent: (Pick<OAIAgent, 'learning'> & Partial<Pick<OAIAgent, 'metadata'>>) | undefined): AgentLearning {
  const settings = normalizeLearning(agent?.learning)
  // Every bot learns and remembers; what it proposes still waits for the owner unless approval is automatic.
  return agent?.metadata?.kind === 'bot' ? { ...settings, enabled: true, memory: true } : settings
}
