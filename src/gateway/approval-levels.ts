/**
 * Approval levels at run time: the level and remembered keys a chat answers by, and storing "Always allow".
 *
 * A chat's level is its own override (`metadata.approval_mode` on the session) or else its agent's or bot's.
 * A helper (a saved agent asked to do part of the work) never goes higher than the chat that started it.
 */

import { isBotAgent } from '../agent-kind.ts'
import { addAlwaysAllow, isApprovalMode, lowerMode } from '../approvals/levels.ts'
import { configOf } from '../session-resource.ts'
import type { SessionIndexRow, Store } from '../store/store.ts'
import type { ApprovalMode } from '../types.ts'

/** Metadata key of a chat's own level. */
export const SESSION_APPROVAL_KEY = 'approval_mode'

export interface Subject {
  /** `bot` when the chat belongs to a bot profile. */
  kind: 'bot' | 'agent'
  id: string
  mode: ApprovalMode
  alwaysAllow: string[]
}

/** Reads levels and writes "Always allow" through the store. */
export class ApprovalLevels {
  constructor(private readonly deps: { store: () => Store | undefined }) {}

  /** The agent or bot whose settings a chat follows; `undefined` for an inline or built-in agent. */
  async #subject(row: SessionIndexRow): Promise<Subject | undefined> {
    const store = this.deps.store()
    if (store === undefined) return undefined
    const config = configOf(row)
    const botId = config.metadata['bot_id'] ?? (isBotAgent(config.agent) ? config.agent.id : undefined)
    if (botId !== undefined) {
      const bot = await store.bots.get(row.ownerId, botId)
      if (bot !== undefined) return { kind: 'bot', id: bot.id, mode: bot.approval_mode ?? 'ask', alwaysAllow: bot.always_allow ?? [] }
    }
    const agent = await store.agents.get(row.ownerId, config.agent.id)
    if (agent !== undefined) return { kind: 'agent', id: agent.id, mode: agent.approval_mode ?? 'ask', alwaysAllow: agent.always_allow ?? [] }
    return undefined
  }

  /** @returns the level the chat answers by: its own override, else its agent's or bot's. */
  async effectiveMode(row: SessionIndexRow, subject?: Subject, memo?: Map<string, Promise<Subject | undefined>>): Promise<ApprovalMode> {
    const own = configOf(row).metadata[SESSION_APPROVAL_KEY]
    if (isApprovalMode(own)) return own
    if (subject !== undefined) return subject.mode
    const config = configOf(row)
    const key = `${row.ownerId}:${config.metadata['bot_id'] ?? config.agent.id}`
    if (memo === undefined) return (await this.#subject(row))?.mode ?? 'ask'
    let found = memo.get(key)
    if (found === undefined) { found = this.#subject(row); memo.set(key, found) }
    return (await found)?.mode ?? 'ask'
  }

  /**
   * What applies to a request shown on this chat.
   * @param sessionId - the chat (the parent of a helper).
   * @param helperAgentId - the saved agent behind a helper that asked; its level caps the chat's.
   */
  async policy(sessionId: string, helperAgentId?: string): Promise<{ level: ApprovalMode; alwaysAllow: string[] } | undefined> {
    const store = this.deps.store()
    const row = await store?.sessions.get(sessionId, 'any')
    if (store === undefined || row === undefined) return undefined
    const subject = await this.#subject(row)
    let level = await this.effectiveMode(row, subject)
    if (helperAgentId !== undefined) {
      const helper = await store.agents.get(row.ownerId, helperAgentId)
      level = lowerMode(level, helper?.approval_mode ?? 'ask')
    }
    return { level, alwaysAllow: subject?.alwaysAllow ?? [] }
  }

  /** Add keys to the chat's agent or bot ("Always allow"). A chat with no saved agent or bot remembers nothing. */
  async remember(sessionId: string, keys: readonly string[]): Promise<void> {
    const store = this.deps.store()
    const row = await store?.sessions.get(sessionId, 'any')
    if (store === undefined || row === undefined) return
    const subject = await this.#subject(row)
    if (subject === undefined) return
    const next = addAlwaysAllow(subject.alwaysAllow, keys)
    if (subject.kind === 'bot') {
      const bot = await store.bots.get(row.ownerId, subject.id)
      if (bot !== undefined) await store.bots.update(row.ownerId, bot.id, { ...bot, always_allow: next, updated_at: Math.floor(Date.now() / 1000) })
      return
    }
    const agent = await store.agents.get(row.ownerId, subject.id)
    if (agent !== undefined) await store.agents.update(row.ownerId, agent.id, { ...agent, always_allow: next, updated_at: Math.floor(Date.now() / 1000) })
  }
}
