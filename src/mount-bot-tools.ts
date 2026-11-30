/**
 * The maker's evolution tools. Every step writes profile, room or schedule data for the caller's own
 * bots; none of them rewrites a harness prompt. All calls are owner-scoped and ask before running.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { OwnerId } from './auth/authenticator.ts'
import { BotInputError, evolveAgentToBot, getBot, updateBotProfile } from './bot-records.ts'
import { appendRoomMessage, createRoom, getRoom, handoffRoom, RoomInputError } from './room-routing.ts'
import type { Store } from './store/store.ts'
import type { BotPresence, BotProfile } from './types.ts'

/** The eight optional evolution steps the maker may offer. */
export const BOT_TOOL_NAMES = [
  'bot_create', 'bot_update', 'bot_social', 'bot_memory_seed',
  'bot_room_create', 'bot_room_add', 'bot_handoff', 'bot_schedule',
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
  bot_social: 'Write bot social layer',
  bot_memory_seed: 'Seed bot memory',
  bot_room_create: 'Create bot room',
  bot_room_add: 'Add bot to room',
  bot_handoff: 'Hand off room',
  bot_schedule: 'Schedule bot in room',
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
      'bot_create',
      'Evolve one of the user\'s saved agents into a separate bot. The source is never changed. Only ids from agent_list.',
      object({
        source_agent_id: { type: 'string', description: 'Id of the saved agent to copy.' },
        name: { type: 'string', minLength: 1, maxLength: 80 },
        handle: { type: 'string', description: 'Lowercase mention handle, 1 to 32 letters, digits, _ or -.' },
        greeting: { type: 'string' },
        social_prompt: { type: 'string', maxLength: 2_000, description: 'Social layer text. Stored as profile data, never in the harness prompt.' },
      }, ['source_agent_id']),
      async (args) => {
        const sourceId = str(args.source_agent_id)
        if (sourceId === undefined) throw new BotInputError('source_agent_id must be a non-empty string')
        const input: { source_agent_id: string; name?: string; handle?: string; greeting?: string; social_prompt?: string } = { source_agent_id: sourceId }
        const name = str(args.name)
        const handle = str(args.handle)
        const greeting = str(args.greeting)
        const social = str(args.social_prompt)
        if (name !== undefined) input.name = name
        if (handle !== undefined) input.handle = handle
        if (greeting !== undefined) input.greeting = greeting
        if (social !== undefined) input.social_prompt = social
        const bot = await evolveAgentToBot(store, owner, input)
        return { id: bot.id, bot_id: bot.id, name: bot.name, handle: bot.handle, source_agent_id: bot.source_agent_id, greeting: bot.greeting }
      },
    ),
    tool(
      'bot_update',
      'Update a bot\'s contact-card fields. Social text, agent instructions and tools are not changed here.',
      object({
        bot_id: { type: 'string' },
        name: { type: 'string', minLength: 1, maxLength: 80 },
        handle: { type: 'string' },
        greeting: { type: 'string' },
        presence: { type: 'string', enum: ['available', 'working', 'needs_you', 'paused'] },
        contact_scope: { type: 'array', items: { type: 'string' }, description: 'Allow-list of bot ids; omit to leave unchanged, null for every bot.' },
      }, ['bot_id']),
      async (args) => {
        const id = idOf(args)
        if (id === '') throw new BotInputError('bot_id must be a non-empty string')
        const patch: {
          name?: string; handle?: string; greeting?: string | null; presence?: BotPresence; contact_scope?: string[] | null
        } = {}
        const name = str(args.name)
        const handle = str(args.handle)
        const greeting = str(args.greeting)
        const presence = str(args.presence)
        const scope = args.contact_scope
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
      'bot_social',
      'Write the social layer for a bot: how it speaks in rooms. Stored as profile data and mounted as one extra prompt section; the copied agent prompt is untouched.',
      object({ bot_id: { type: 'string' }, social_prompt: { type: 'string', maxLength: 2_000 } }, ['bot_id', 'social_prompt']),
      async (args) => {
        const id = idOf(args)
        if (id === '') throw new BotInputError('bot_id must be a non-empty string')
        const social = str(args.social_prompt)
        if (social === undefined) throw new BotInputError('social_prompt must be a non-empty string')
        const updated = await updateBotProfile(store, owner, id, { social_prompt: social })
        if (updated === undefined) throw new BotInputError(`bot "${id}" not found`)
        return { id: updated.id, social_prompt: updated.social_prompt }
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
      'bot_room_create',
      'Create a room for a bot. A DM has exactly one bot member; a group may name several. The bot\'s greeting, if any, is posted as the first line.',
      object({
        bot_id: { type: 'string' },
        kind: { type: 'string', enum: ['dm', 'group'] },
        name: { type: 'string' },
        member_bot_ids: { type: 'array', items: { type: 'string' } },
      }, ['bot_id']),
      async (args) => {
        const bot = await ownBot(idOf(args))
        const kind = args.kind === 'group' ? 'group' : 'dm'
        const extra = strs(args.member_bot_ids) ?? []
        const members = kind === 'dm' ? [bot.id] : [bot.id, ...extra.filter(id => id !== bot.id)]
        const name = str(args.name) ?? null
        const room = await createRoom(store, owner, { kind, name, member_bot_ids: members })
        if (bot.greeting !== null && bot.greeting !== undefined && bot.greeting.trim() !== '') {
          await appendRoomMessage(store, owner, room.id, { author: { kind: 'bot', bot_id: bot.id }, text: bot.greeting })
        }
        return room
      },
    ),
    tool(
      'bot_room_add',
      'Add one of the user\'s bots to an existing room.',
      object({ room_id: { type: 'string' }, bot_id: { type: 'string' } }, ['room_id', 'bot_id']),
      async (args) => {
        const roomId = str(args.room_id)
        const botId = idOf(args)
        if (roomId === undefined) throw new BotInputError('room_id must be a non-empty string')
        const room = await getRoom(store, owner, roomId)
        if (room === undefined) throw new RoomInputError(`room "${roomId}" not found`)
        await ownBot(botId)
        if (room.member_bot_ids.includes(botId)) throw new RoomInputError(`bot "${botId}" is already a room member`)
        const next = { ...room, member_bot_ids: [...room.member_bot_ids, botId], updated_at: new Date().toISOString() }
        const saved = await store.rooms.update(owner, roomId, next)
        if (saved === undefined) throw new RoomInputError(`room "${roomId}" not found`)
        await appendRoomMessage(store, owner, roomId, { author: { kind: 'you' }, role: 'activity', text: `Added @${(await ownBot(botId)).name} to the room.` })
        return saved
      },
    ),
    tool(
      'bot_handoff',
      'Transfer the room to another member bot. The target must already be in the room.',
      object({ room_id: { type: 'string' }, target_bot_id: { type: 'string' }, note: { type: 'string' } }, ['room_id', 'target_bot_id']),
      async (args) => {
        const roomId = str(args.room_id)
        const target = str(args.target_bot_id)
        if (roomId === undefined || target === undefined) throw new BotInputError('room_id and target_bot_id are required')
        const saved = await handoffRoom(store, owner, roomId, target, str(args.note))
        if (saved === undefined) throw new RoomInputError(`room "${roomId}" not found`)
        return { id: saved.id, active_bot_id: saved.active_bot_id }
      },
    ),
    tool(
      'bot_schedule',
      'Create a schedule whose run delivers its result into a room. The bot must be a member of that room.',
      object({
        room_id: { type: 'string' },
        bot_id: { type: 'string' },
        title: { type: 'string', minLength: 1 },
        prompt: { type: 'string', minLength: 1 },
        timing: { type: 'object', description: 'Existing schedule timing, e.g. { "kind": "daily", "time": "09:00" }.' },
      }, ['room_id', 'bot_id', 'title', 'prompt', 'timing']),
      async (args) => {
        const roomId = str(args.room_id)
        const botId = idOf(args)
        const title = str(args.title)
        const prompt = str(args.prompt)
        const timing = args.timing
        if (roomId === undefined || botId === undefined || title === undefined || prompt === undefined || typeof timing !== 'object' || timing === null) {
          throw new BotInputError('room_id, bot_id, title, prompt and timing are required')
        }
        const room = await getRoom(store, owner, roomId)
        if (room === undefined) throw new RoomInputError(`room "${roomId}" not found`)
        if (!room.member_bot_ids.includes(botId)) throw new RoomInputError('bot must be a member of the room')
        return await deps.createRoomSchedule({
          title,
          prompt,
          timing: timing as Record<string, unknown>,
          delivery: { kind: 'room', room_id: roomId, bot_id: botId },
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
