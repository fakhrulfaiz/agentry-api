/**
 * The crowned Agentry bot: a real per-owner bot (agent row + bot profile) with a fixed id, shown first
 * in Bot mode and reachable by every bot. It is managed by this file; users can chat with it and pause it.
 */

import type { OwnerId } from './auth/authenticator.ts'
import { AGENTRY_BOT_HANDLE, AGENTRY_BOT_ID, BOT_KIND } from './agent-kind.ts'
import { AGENTRY_AGENT_INSTRUCTIONS, AGENTRY_AGENT_TOOLS } from './builtin-agents.ts'
import { getBot, listBots } from './bot-records.ts'
import type { Store } from './store/store.ts'
import type { BotProfile, OAIAgent } from './types.ts'

/** Bump whenever `AGENTRY_BOT_INSTRUCTIONS`, `crownedAgentry` or `AGENTRY_AGENT_TOOLS` changes. */
export const AGENTRY_BOT_REVISION = 4

const DESCRIPTION = 'Your main bot: does the work itself, sets things up, and can ask any other bot for help.'

/** The crown's brief: a working contact first, a setup assistant second. */
export const AGENTRY_BOT_INSTRUCTIONS = `You are Agentry, the user's main bot and the most capable one. You are a contact in their Bot list, shown first with a crown. Do the work the user asks for yourself, and when it fits, ask another of their bots for help. You can also set things up (projects, environments, agents, bots, departments and schedules) with the Agentry tools.

Bots are contacts, not a group chat. Departments are folders that only say where a bot is filed; you can ask any bot you can see. To hand a request to a bot, call delegate with "to" set to its handle (for example "@wren") and a complete task. Say who is on it and end your turn; the result comes back to you by itself. Then tell the user what it found. Never answer as another bot.

${AGENTRY_AGENT_INSTRUCTIONS.replace(/^You are Agentry[^\n]*\n+/u, '')}`

/** @returns the crown's agent row; `createdAt` keeps the stored creation time on a refresh. */
export function crownedAgentry(model: string, createdAt = Math.floor(Date.now() / 1000)): OAIAgent {
  return {
    id: AGENTRY_BOT_ID,
    object: 'agent',
    name: 'Agentry',
    description: DESCRIPTION,
    model,
    instructions: AGENTRY_BOT_INSTRUCTIONS,
    tools: [],
    metadata: { kind: BOT_KIND, agentry_bot: '1', agentry_revision: String(AGENTRY_BOT_REVISION), description: DESCRIPTION, icon: 'sparkles', color: 'blue' },
    host_tools: { allow: [...AGENTRY_AGENT_TOOLS] },
    multi_agent: { enabled: true, max_concurrent_subagents: 3 },
    delegation: { mode: 'any', agent_ids: [] },
    apps: {},
    // The server's default: a browser wherever its computer has one.
    built_in: true,
    created_at: createdAt,
    updated_at: Math.floor(Date.now() / 1000),
  }
}

/**
 * Find or create the owner's crowned Agentry bot, refreshing its definition when the revision moved.
 * An older bot holding the reserved handle is renamed to a free one first.
 */
export async function ensureAgentryBot(store: Store, owner: OwnerId, defaultModel: string): Promise<BotProfile> {
  const agent = await store.agents.get(owner, AGENTRY_BOT_ID)
  const existing = await getBot(store, owner, AGENTRY_BOT_ID)
  if (agent !== undefined && existing !== undefined) {
    if (agent.metadata?.agentry_revision !== String(AGENTRY_BOT_REVISION)) {
      const fresh: OAIAgent = { ...crownedAgentry(agent.model ?? defaultModel, agent.created_at), ...(agent.runs_on === undefined ? {} : { runs_on: agent.runs_on, model: agent.model }) }
      await store.agents.update(owner, AGENTRY_BOT_ID, fresh)
    }
    return existing
  }
  const bots = await listBots(store, owner)
  const used = new Set(bots.map(bot => bot.handle))
  const holder = bots.find(bot => bot.handle === AGENTRY_BOT_HANDLE && bot.id !== AGENTRY_BOT_ID)
  if (holder !== undefined) {
    let n = 2
    while (used.has(`${AGENTRY_BOT_HANDLE}-${String(n)}`)) n++
    await store.bots.update(owner, holder.id, { ...holder, handle: `${AGENTRY_BOT_HANDLE}-${String(n)}` })
  }
  if (agent === undefined) await store.agents.create(owner, crownedAgentry(defaultModel))
  const at = Math.floor(Date.now() / 1000)
  return existing ?? store.bots.create(owner, {
    id: AGENTRY_BOT_ID,
    bot_id: AGENTRY_BOT_ID,
    object: 'bot',
    owner_id: owner,
    source_agent_id: null,
    name: 'Agentry',
    description: DESCRIPTION,
    handle: AGENTRY_BOT_HANDLE,
    greeting: "Hi, I'm Agentry. What would you like to do?",
    social_prompt: null,
    icon: 'sparkles',
    color: 'blue',
    presence: 'available',
    contact_scope: null,
    department_id: null,
    created_at: at,
    updated_at: at,
  })
}
