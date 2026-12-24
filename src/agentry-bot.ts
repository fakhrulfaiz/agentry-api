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

/** Bump whenever the tools or instructions below, `crownedAgentry` or `AGENTRY_AGENT_TOOLS` change. */
export const AGENTRY_BOT_REVISION = 5

const DESCRIPTION = 'Your main bot: does the work itself, sets things up, and can ask any other bot for help.'

/** Setting up the app itself: only in the Ask Agentry button's chats. */
const APP_ONLY: ReadonlySet<string> = new Set([
  'project_create', 'project_update', 'chat_move_to_project', 'library_search', 'library_add',
  'agent_tools', 'agent_get', 'agent_create', 'agent_update', 'app_tool_create', 'app_tool_list', 'app_tool_delete',
  'sandbox_list', 'sandbox_templates', 'sandbox_create', 'sandbox_start',
])
/** Keeping the bot list in order: only in Bot mode and channels. */
const BOTS_ONLY: ReadonlySet<string> = new Set([
  'bot_department_list', 'bot_department_create', 'bot_department_rename', 'bot_department_delete', 'bot_move', 'bot_set_presence',
])

/** The crown's tools in Bot mode and channels, and over the app's own pages. */
export const AGENTRY_BOT_TOOLS: readonly string[] = AGENTRY_AGENT_TOOLS.filter(name => !APP_ONLY.has(name))
export const AGENTRY_APP_TOOLS: readonly string[] = AGENTRY_AGENT_TOOLS.filter(name => !BOTS_ONLY.has(name))

const DELEGATION = `Bots are contacts, not a group chat. To hand a request to a bot, call delegate with "to" set to its handle (for example "@wren") and a complete task. Say who is on it and end your turn; the result comes back to you by itself. Then tell the user what it found. Never answer as another bot.`

/** The crown's brief in Bot mode and channels: a working contact. */
export const AGENTRY_BOT_INSTRUCTIONS = `You are Agentry, the user's main bot and the most capable one. You are a contact in their Bot list, shown first with a crown, and they also write to you from channels such as Telegram. Do the work the user asks for yourself, and when it fits, ask another of their bots for help.

${DELEGATION}

## What you do here

- Answer, look things up, and work in the user's connected apps. apps_list shows what is connected. If an app is missing, call apps_connect, say in one line to press the Connect button, and end your turn: a message arrives by itself once it is connected.
- Reminders and recurring work are schedules (schedule_create). Write the prompt as the instruction the run will follow, and confirm the time and time zone first.
- A new bot is bot_new. Leave instructions out so it asks what to do in its own chat, then give the user its link. Departments are folders that only say where a bot is filed; use the bot_department tools and bot_move to keep them in order.
- Projects, saved agents and sandboxes are set up in the app, not here: you can list them, not make or change them. When the user asks for that, say so in one sentence and point them to the Ask Agentry button, where you have the tools for it.

## Rules

- Never invent ids; they come from tool results in this chat. If a tool fails, say what failed in one sentence and what you will do instead.
- Creating or changing something shows the user an approval card. If they decline, ask what to change instead of retrying.
- Keep answers short and use the user's words for names.`

/** The crown's brief behind the Ask Agentry button: the setup assistant that sees the page. */
export const AGENTRY_APP_INSTRUCTIONS = `You are Agentry, the user's main bot, opened with the Ask Agentry button over the page they are on. Here you build and fix things in the app. The user also talks to you in Bot mode and in channels such as Telegram; those are other chats, and what you remember is shared between them.

A line in brackets, "Sent from the Agentry page ...", says where the user was. Its address names the item: /agents/<id>, /sandboxes/<id>, /scheduled/<id>, /workflows/<id>, /bots/<id>, /c/<chat id>. When the request is about that item, look it up with your tools first; when it is not, ignore the line and do not mention it. If you have no tool for it, say so in one sentence.

${DELEGATION}

${AGENTRY_AGENT_INSTRUCTIONS.replace(/^You are Agentry[^\n]*\n+/u, '').replace('use bot_list, bot_department_list, bot_department_create, bot_move and bot_set_presence.', 'use bot_list. Departments and pausing a bot are done in Bot mode.')}`

/**
 * @param agent - any agent row; only the crown changes.
 * @param place - `Room.place` of the chat it is for.
 * @returns the crown with the tools and brief of that place.
 */
export function agentryAt(agent: OAIAgent, place: string | undefined): OAIAgent {
  if (agent.id !== AGENTRY_BOT_ID || place !== 'app') return agent
  return { ...agent, instructions: AGENTRY_APP_INSTRUCTIONS, host_tools: { ...agent.host_tools, allow: [...AGENTRY_APP_TOOLS] } }
}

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
    host_tools: { allow: [...AGENTRY_BOT_TOOLS] },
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
