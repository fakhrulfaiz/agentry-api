/**
 * The maker's evolution tools. Every step writes profile, room or schedule data for the caller's own
 * bots; none of them rewrites a harness prompt. All calls are owner-scoped and ask before running.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { OwnerId } from './auth/authenticator.ts'
import { BotInputError, getBot, updateBotProfile } from './bot-records.ts'
import { appendRoomMessage, ensureBotChat, RoomInputError } from './room-routing.ts'
import type { Store } from './store/store.ts'
import type { BotPresence, BotProfile } from './types.ts'

/** The optional evolution steps the maker may offer after the dialog has made the bot. */
export const BOT_TOOL_NAMES = [
  'bot_update', 'bot_memory_seed',
  'bot_department_set', 'bot_contact_set', 'bot_chat_open', 'bot_schedule',
] as const
const BOT_TOOL_SET: ReadonlySet<string> = new Set<string>(BOT_TOOL_NAMES)

/** The room a scheduled run speaks into; the host turns it into session metadata and a transcript post. */
export interface RoomScheduleDeliveryTarget {
  kind: 'room'
  room_id: string
  bot_id: string
}

/** A schedule whose run delivers one result into a room; the host owns the real session and service. */
export interface RoomScheduleInput {
  title: string
  prompt: string
  timing: Record<string, unknown>
  delivery: RoomScheduleDeliveryTarget
}

export interface BotToolsDeps {
  owner: OwnerId
  store: Store
  /** Copy the source agent's approved or active learned notes into the bot. */
  seedMemory: (sourceAgentId: string, botId: string) => Promise<unknown>
  /** Create a room-scoped schedule through the host's schedule service. */
  createRoomSchedule: (input: RoomScheduleInput) => Promise<{ id: string }>
}

interface Args {
  [key: string]: unknown
}

const object = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const str = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined)
const strs = (value: unknown): string[] | undefined => (
  Array.isArray(value) && value.every(item => typeof item === 'string') ? value as string[] : undefined
)
const idOf = (args: Args): string => str(args.bot_id) ?? str(args.id) ?? ''
const LABELS: Readonly<Record<string, string>> = {
  bot_create: 'Evolve agent into bot',
  bot_update: 'Update bot',
  bot_memory_seed: 'Seed bot memory',
  bot_department_set: 'Move bot to department',
  bot_contact_set: 'Set who the bot can ask',
  bot_chat_open: 'Open bot chat',
  bot_schedule: 'Schedule bot',
}

/** Wrap one tool, turning expected input errors into readable results for the model. */
function tool(name: string, description: string, parameters: Record<string, unknown>, run: (args: Args) => Promise<unknown>): ToolDefinition {
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'string' },
      render(_args: unknown, value: unknown) {
        return [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }]
      },
    },
    async execute(args: unknown) {
      try {
        return JSON.stringify(await run((args ?? {}) as Args))
      } catch (error) {
        if (error instanceof BotInputError || error instanceof RoomInputError) return JSON.stringify({ error: error.message })
        throw error
      }
    },
  } as ToolDefinition
}

/**
 * Register the maker's tools and the approval handler on a maker session's scope.
 * @param agentCtx - agent-scoped Cordis context from `agents.create` setup.
 * @param deps - session owner, store and the two host services the steps need.
 */
export function mountBotTools(agentCtx: Context, deps: BotToolsDeps): void {
  const { owner, store } = deps
  const ownBot = async (id: string): Promise<BotProfile> => {
    const bot = await getBot(store, owner, id)
    if (bot === undefined) throw new BotInputError(`bot "${id}" not found`)
    return bot
  }

  const tools: ToolDefinition[] = [
    tool(
      'bot_update',
      'Update a bot\'s contact-card fields. Agent instructions and tools are not changed here.',
      object({
        bot_id: { type: 'string' },
        name: { type: 'string', minLength: 1, maxLength: 80 },
        handle: { type: 'string' },
        greeting: { type: 'string' },
        presence: { type: 'string', enum: ['available', 'working', 'needs_you', 'paused'] },
        contact_scope: { type: ['array', 'null'], items: { type: 'string' }, description: 'Allow-list of bot ids; omit to leave unchanged, null for every bot.' },
        department_id: { type: ['string', 'null'] },
      }, ['bot_id']),
      async (args) => {
        const id = idOf(args)
        if (id === '') throw new BotInputError('bot_id must be a non-empty string')
        const patch: {
          name?: string; handle?: string; greeting?: string | null; presence?: BotPresence; contact_scope?: string[] | null; department_id?: string | null
        } = {}
        const name = str(args.name)
        const handle = str(args.handle)
        const greeting = str(args.greeting)
        const presence = str(args.presence)
        const scope = args.contact_scope
        if (args.department_id === null) patch.department_id = null
        else if (str(args.department_id) !== undefined) patch.department_id = str(args.department_id) as string
        if (name !== undefined) patch.name = name
        if (handle !== undefined) patch.handle = handle
        if (greeting !== undefined) patch.greeting = greeting
        if (presence !== undefined) patch.presence = presence as BotPresence
        if (scope === null) patch.contact_scope = null
        else if (scope !== undefined) {
          const ids = strs(scope)
          if (ids === undefined) throw new BotInputError('contact_scope must be an array of bot ids or null')
          patch.contact_scope = ids
        }
        const updated = await updateBotProfile(store, owner, id, patch)
        if (updated === undefined) throw new BotInputError(`bot "${id}" not found`)
        return { id: updated.id, name: updated.name, handle: updated.handle, presence: updated.presence }
      },
    ),
    tool(
      'bot_memory_seed',
      'Copy approved or active learned notes from the source agent into the bot. A copy, not a live link.',
      object({ bot_id: { type: 'string' }, source_agent_id: { type: 'string', description: 'Defaults to the bot\'s source agent.' } }, ['bot_id']),
      async (args) => {
        const bot = await ownBot(idOf(args))
        const sourceId = str(args.source_agent_id) ?? bot.source_agent_id
        if (sourceId === undefined || sourceId === null) throw new BotInputError('no source agent to seed memory from')
        if (await store.agents.get(owner, sourceId) === undefined) throw new BotInputError(`agent "${sourceId}" not found`)
        const result = await deps.seedMemory(sourceId, bot.id)
        return { bot_id: bot.id, source_agent_id: sourceId, ...(typeof result === 'object' && result !== null ? result : {}) }
      },
    ),
    tool(
      'bot_department_set',
      'File a bot in one of the user\'s departments, or in none. Departments are folders: this never changes who the bot can ask.',
      object({ bot_id: { type: 'string' }, department_id: { type: ['string', 'null'] } }, ['bot_id', 'department_id']),
      async (args) => {
        const id = idOf(args)
        const updated = await updateBotProfile(store, owner, id, { department_id: args.department_id === null ? null : str(args.department_id) ?? null })
        if (updated === undefined) throw new BotInputError(`bot "${id}" not found`)
        return { id: updated.id, department_id: updated.department_id ?? null }
      },
    ),
    tool(
      'bot_contact_set',
      'Set who a bot may ask: a list of bot ids, or null for every bot. Agentry is always reachable.',
      object({ bot_id: { type: 'string' }, contact_scope: { type: ['array', 'null'], items: { type: 'string' } } }, ['bot_id', 'contact_scope']),
      async (args) => {
        const id = idOf(args)
        const ids = args.contact_scope === null ? null : strs(args.contact_scope)
        if (ids === undefined) throw new BotInputError('contact_scope must be an array of bot ids or null')
        const updated = await updateBotProfile(store, owner, id, { contact_scope: ids })
        if (updated === undefined) throw new BotInputError(`bot "${id}" not found`)
        return { id: updated.id, contact_scope: updated.contact_scope }
      },
    ),
    tool(
      'bot_chat_open',
      'Open the bot\'s 1:1 chat and post its greeting as the first line when the chat is new.',
      object({ bot_id: { type: 'string' } }, ['bot_id']),
      async (args) => {
        const bot = await ownBot(idOf(args))
        const { room, created } = await ensureBotChat(store, owner, bot.id)
        if (created && bot.greeting !== null && bot.greeting !== undefined && bot.greeting.trim() !== '') {
          await appendRoomMessage(store, owner, room.id, { author: { kind: 'bot', bot_id: bot.id }, text: bot.greeting })
        }
        return { room_id: room.id, bot_id: bot.id, link: `/bots/${bot.id}` }
      },
    ),
    tool(
      'bot_schedule',
      'Create a schedule whose run delivers its result into the bot\'s 1:1 chat.',
      object({
        bot_id: { type: 'string' },
        title: { type: 'string', minLength: 1 },
        prompt: { type: 'string', minLength: 1 },
        timing: { type: 'object', description: 'Existing schedule timing, e.g. { "kind": "daily", "time": "09:00" }.' },
      }, ['bot_id', 'title', 'prompt', 'timing']),
      async (args) => {
        const botId = idOf(args)
        const title = str(args.title)
        const prompt = str(args.prompt)
        const timing = args.timing
        if (botId === '' || title === undefined || prompt === undefined || typeof timing !== 'object' || timing === null) {
          throw new BotInputError('bot_id, title, prompt and timing are required')
        }
        await ownBot(botId)
        const { room } = await ensureBotChat(store, owner, botId)
        return await deps.createRoomSchedule({
          title,
          prompt,
          timing: timing as Record<string, unknown>,
          delivery: { kind: 'room', room_id: room.id, bot_id: botId },
        })
      },
    ),
  ]
  for (const definition of tools) agentCtx.tools.register(definition)

  // Every evolution step is a write, so every one asks first. A bare test double may lack `on`.
  if (typeof (agentCtx as { on?: unknown }).on !== 'function') return
  const approve = async (exec: { name: string; arguments: unknown }, next: () => Promise<unknown>): Promise<unknown> => {
    if (!BOT_TOOL_SET.has(exec.name)) return next()
    const args = (exec.arguments ?? {}) as Args
    const label = LABELS[exec.name] ?? exec.name
    const target = str(args.name) ?? str(args.bot_id) ?? str(args.room_id) ?? str(args.source_agent_id) ?? ''
    const text = `${label}${target === '' ? '' : ` "${target}"`}`
    return { kind: 'ask' as const, reason: text, displayReason: { en: text } }
  }
  agentCtx.on('tools/pre-execute', approve as never)
}
