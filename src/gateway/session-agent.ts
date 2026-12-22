import type { OwnerId } from '../auth/authenticator.ts'
import type { Store } from '../store/store.ts'

/**
 * A chat keeps a copy of the agent it was made with. When the saved agent (a bot) changed since, the copy takes its current
 * definition (instructions, tools, browser) and keeps what the chat runs on, its own model and its reasoning effort. Nothing happens for a chat
 * or an agent that is gone.
 */
export async function refreshSessionAgent(store: Pick<Store, 'sessions' | 'agents'>, owner: OwnerId, sessionId: string): Promise<void> {
  const row = await store.sessions.get(sessionId, owner)
  if (row?.body == null || row.agentId == null) return
  const agent = await store.agents.get(owner, row.agentId)
  if (agent === undefined) return
  const { model, reasoning, runs_on: runsOn } = row.body.agent
  const { reasoning: _own, runs_on: _now, ...current } = agent
  await store.sessions.update(sessionId, owner, { body: { ...row.body, agent: { ...current, model, ...(runsOn === undefined ? {} : { runs_on: runsOn }), ...(reasoning === undefined ? {} : { reasoning }) } } })
}
