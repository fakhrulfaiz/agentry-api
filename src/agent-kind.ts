/**
 * One marker for bot agent rows, plus the saved-agent reads every agent
 * boundary should use so bots never appear in pickers, listings or limits.
 */

import type { OwnerId } from './auth/authenticator.ts'
import type { ListQuery } from './http.ts'
import type { Store } from './store/store.ts'
import type { OAIAgent, OAIListResponse } from './types.ts'

/** Marker on an agent row that was evolved into a bot. */
export const BOT_KIND = 'bot'

/** Fixed id of every owner's crowned Agentry bot, and its reserved handle. */
export const AGENTRY_BOT_ID = 'agentry_bot'
export const AGENTRY_BOT_HANDLE = 'agentry'

/** What the owner may set on the crown's agent row; the rest of it is ours, and a new revision keeps these. */
export const CROWN_AGENT_SETTINGS = ['model', 'runs_on', 'brain', 'reasoning', 'preset', 'tool_groups', 'app_tool_groups', 'mcp_servers', 'browser', 'screen', 'computers', 'learning', 'skills', 'send_policy', 'hand_over_coding', 'delegation', 'multi_agent', 'apps'] as const satisfies ReadonlyArray<keyof OAIAgent>

/** @returns whether an agent row is the crowned Agentry bot. */
export function isCrownedAgent(agent: { id?: string; metadata?: Record<string, string> | null }): boolean {
  return agent.id === AGENTRY_BOT_ID || agent.metadata?.agentry_bot === '1'
}

/** @returns whether an agent row is a bot; the shared listing filter. */
export function isBotAgent(agent: { metadata?: Record<string, string> | null }): boolean {
  return agent.metadata?.kind === BOT_KIND
}

/**
 * @param store - owner-scoped store.
 * @param owner - calling principal.
 * @param id - agent id.
 * @returns the saved agent, or `undefined` when missing, foreign or a bot.
 */
export async function getSavedAgent(store: Store, owner: OwnerId, id: string): Promise<OAIAgent | undefined> {
  const agent = await store.agents.get(owner, id)
  return agent !== undefined && !isBotAgent(agent) ? agent : undefined
}

/**
 * Lists saved agents only, filling the requested page past bot rows.
 * @param store - owner-scoped store.
 * @param owner - calling principal.
 * @param q - cursor, limit and order from the caller.
 * @returns a page of saved agents with bot rows removed.
 */
export async function listSavedAgents(store: Store, owner: OwnerId, q: ListQuery): Promise<OAIListResponse<OAIAgent>> {
  const wanted = Math.max(1, q.limit)
  const perPage = Math.max(wanted, 100)
  const found: OAIAgent[] = []
  let after = q.after
  let hasMore = false

  // The saved-agent limit is 100, so ten pages of 100 cover even a roster made
  // mostly of bots without risking a loop against a store that ignores cursors.
  for (let page = 0; page < 10; page += 1) {
    const request: ListQuery = { limit: perPage }
    if (q.order !== undefined) request.order = q.order
    if (after !== undefined) request.after = after
    const row = await store.agents.list(owner, request)
    found.push(...row.data.filter(agent => !isBotAgent(agent)))
    hasMore = row.has_more
    after = row.last_id ?? undefined
    if (found.length >= wanted || !hasMore || after === undefined) break
  }

  const data = found.slice(0, wanted)
  return {
    object: 'list',
    data,
    first_id: data[0]?.id ?? null,
    last_id: data.at(-1)?.id ?? null,
    has_more: hasMore || found.length > wanted,
  }
}
