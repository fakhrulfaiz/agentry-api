/**
 * Agentry host side of `session_search`: Postgres full-text over the stored messages of one saved
 * agent's chats. Every read is filtered by owner and agent; the model supplies a session id, never a scope.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { OwnerId } from './auth/authenticator.ts'
import { RECALL_LIMITS, sessionSearchTool, type RecallMessage, type RecallScope, type SessionSearchSource } from './self-learning/recall.ts'
import type { RecallRow, Store } from './store/store.ts'

const iso = (seconds: number): string => new Date(seconds * 1000).toISOString()
const message = (row: RecallRow): RecallMessage => ({ ref: row.seq, role: row.role, text: row.text })

/** The recall source for saved agents that learn; the scope's agent is required. */
export function createAgentryRecallSource(store: () => Store, ownerOf: (scope: RecallScope) => OwnerId | undefined): SessionSearchSource {
  const scoped = (scope: RecallScope): { owner: OwnerId; agentId: string } | undefined => {
    const owner = ownerOf(scope)
    return owner === undefined || scope.agent === undefined ? undefined : { owner, agentId: scope.agent.agentId }
  }
  return {
    async discover(scope, query, limit) {
      const who = scoped(scope)
      if (who === undefined) return []
      const data = store().learningData
      const best = await data.searchSessions(who.owner, who.agentId, query, limit, scope.excludeSessionId)
      const headers = await data.headers(who.owner, who.agentId, best.map(row => row.session_id))
      const hits = []
      for (const [index, row] of best.entries()) {
        // The top hit carries its neighbours; the rest only the matching message.
        const messages = index === 0
          ? await data.window(who.owner, who.agentId, row.session_id, row.seq, RECALL_LIMITS.contextRadius)
          : [row]
        hits.push({
          sessionId: row.session_id,
          title: headers.get(row.session_id)?.title ?? row.session_id,
          at: iso(row.created_at),
          messages: messages.map(message),
        })
      }
      return hits
    },
    async within(scope, sessionId, query, limit) {
      const who = scoped(scope)
      if (who === undefined || sessionId === scope.excludeSessionId) return undefined
      const { total } = await store().learningData.edge(who.owner, who.agentId, sessionId, 'head', 1)
      if (total === 0) return undefined
      return (await store().learningData.searchWithin(who.owner, who.agentId, sessionId, query, limit)).map(message)
    },
    async around(scope, sessionId, ref, radius) {
      const who = scoped(scope)
      if (who === undefined || sessionId === scope.excludeSessionId) return undefined
      const rows = await store().learningData.window(who.owner, who.agentId, sessionId, ref, radius)
      return rows.length === 0 ? undefined : rows.map(message)
    },
    async read(scope, sessionId, which, count) {
      const who = scoped(scope)
      if (who === undefined || sessionId === scope.excludeSessionId) return undefined
      const { rows, total } = await store().learningData.edge(who.owner, who.agentId, sessionId, which, count)
      if (total === 0) return undefined
      const header = (await store().learningData.headers(who.owner, who.agentId, [sessionId])).get(sessionId)
      return { sessionId, title: header?.title ?? sessionId, at: header === undefined ? '' : iso(header.at), total, messages: rows.map(message) }
    },
  }
}

/** Mount `session_search` on an agent scope for a saved agent that learns. */
export function mountSessionSearchTool(agentCtx: Context, deps: { store: Store; owner: OwnerId; agentId: string; sessionId?: string | undefined; autoApprove?: boolean }): void {
  const source = createAgentryRecallSource(() => deps.store, () => deps.owner)
  const scope = (): RecallScope => ({
    principal: { kind: 'owner', id: deps.owner },
    agent: { agentId: deps.agentId, memory: false, autoApprove: deps.autoApprove ?? false },
    excludeSessionId: deps.sessionId,
  })
  agentCtx.tools.register(sessionSearchTool(source, scope) as unknown as ToolDefinition)
}
