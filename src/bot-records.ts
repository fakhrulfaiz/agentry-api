/**
 * Bot profiles and the one predicate that marks an agent row as a bot.
 *
 * A bot is a separate agent row copied from a saved agent, not an alias of it.
 * The source is never changed. `metadata.kind = 'bot'` is the single marker;
 * every agent listing and picker must filter with `isBotAgent`.
 */

import type { OwnerId } from './auth/authenticator.ts'
import { AGENT_COLOR_NAMES, AGENT_ICON_NAMES } from './agent-avatar.ts'
import { BOT_KIND, isBotAgent } from './agent-kind.ts'
import { createSavedAgent } from './agent-service.ts'
import type { Store } from './store/store.ts'
import type { BotPresence, BotProfile, BotUpdate } from './types.ts'

export { BOT_KIND, isBotAgent } from './agent-kind.ts'

const HANDLE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const SOCIAL_PROMPT_MAX = 2_000
const NAME_MAX_BYTES = 120
const GREETING_MAX_BYTES = 500
const BOT_LIMIT = 100
const PRESENCES: ReadonlySet<string> = new Set<BotPresence>(['available', 'working', 'needs_you', 'paused'])

/** Invalid bot input, with a message the caller can act on. */
export class BotInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BotInputError'
  }
}

/** @returns a stable handle derived from a display name. */
function handleFrom(name: string): string {
  const base = name.toLowerCase().normalize('NFKD').replaceAll(/[^a-z0-9]+/gu, '-').replaceAll(/^-+|-+$/gu, '').slice(0, 24)
  return HANDLE.test(base) ? base : 'bot'
}

/** @returns the handle made unique among the owner's bots. */
function uniqueHandle(base: string, used: ReadonlySet<string>): string {
  if (!used.has(base)) return base
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base.slice(0, 28)}-${String(n)}`
    if (!used.has(candidate)) return candidate
  }
  throw new BotInputError('no free handle for this bot name')
}

function now(): number {
  return Math.floor(Date.now() / 1000)
}

/** @returns the owner's bots, newest first. */
export async function listBots(store: Store, owner: OwnerId): Promise<BotProfile[]> {
  const page = await store.bots.list(owner, { limit: BOT_LIMIT })
  return page.data
}

/** @returns the owner's bot, or `undefined` for a missing or foreign id. */
export async function getBot(store: Store, owner: OwnerId, id: string): Promise<BotProfile | undefined> {
  return store.bots.get(owner, id)
}

/** @returns a bot profile built from a copied agent id. */
function profile(input: {
  id: string; owner: OwnerId; sourceId: string | null; name: string; description: string | null
  handle: string; greeting: string | null; socialPrompt: string | null
  icon?: string; color?: string
}): BotProfile {
  const at = now()
  return {
    id: input.id,
    bot_id: input.id,
    object: 'bot',
    owner_id: input.owner,
    source_agent_id: input.sourceId,
    name: input.name,
    description: input.description,
    handle: input.handle,
    greeting: input.greeting,
    social_prompt: input.socialPrompt,
    ...(input.icon !== undefined ? { icon: input.icon } : {}),
    ...(input.color !== undefined ? { color: input.color } : {}),
    presence: 'available',
    contact_scope: null,
    created_at: at,
    updated_at: at,
  }
}

/**
 * Copy a saved agent into a new bot with its own id and profile.
 * @throws BotInputError when the source is not the owner's, the handle is used,
 * or the owner is at the bot limit.
 */
export async function evolveAgentToBot(store: Store, owner: OwnerId, input: {
  source_agent_id: string
  handle?: string
  name?: string
  greeting?: string
  social_prompt?: string
}): Promise<BotProfile> {
  const source = await store.agents.get(owner, input.source_agent_id)
  if (source === undefined) throw new BotInputError(`agent "${input.source_agent_id}" not found`)
  if (isBotAgent(source)) throw new BotInputError('a bot cannot be evolved from another bot')

  const existing = await listBots(store, owner)
  if (existing.length >= BOT_LIMIT) throw new BotInputError(`bot limit reached (${String(BOT_LIMIT)})`)
  const used = new Set(existing.map(row => row.handle))
  const handle = input.handle ?? uniqueHandle(handleFrom(input.name ?? source.name ?? 'bot'), used)
  if (!HANDLE.test(handle)) throw new BotInputError('handle must be 1 to 32 lowercase letters, digits, _ or -')
  if (used.has(handle)) throw new BotInputError(`handle "${handle}" is already used by one of your bots`)
  if (input.social_prompt !== undefined && Buffer.byteLength(input.social_prompt, 'utf8') > SOCIAL_PROMPT_MAX) {
    throw new BotInputError(`social_prompt must be at most ${String(SOCIAL_PROMPT_MAX)} bytes`)
  }

  const agent = await createSavedAgent(store, owner, {
    model: source.model,
    name: input.name ?? source.name,
    instructions: source.instructions,
    metadata: { ...source.metadata, kind: BOT_KIND },
    tools: source.tools,
    // Optional fields are spread only when present: CreateAgentParams uses
    // exactOptionalPropertyTypes, so an explicit `undefined` is not "absent".
    ...(source.description !== undefined ? { description: source.description } : {}),
    ...(source.apps !== undefined ? { apps: source.apps } : {}),
    ...(source.send_policy !== undefined ? { send_policy: source.send_policy } : {}),
    ...(source.skills !== undefined ? { skills: source.skills } : {}),
    ...(source.browser !== undefined ? { browser: source.browser } : {}),
    ...(source.learning !== undefined ? { learning: source.learning } : {}),
    ...(source.host_tools !== undefined ? { host_tools: source.host_tools } : {}),
    ...(source.multi_agent !== undefined ? { multi_agent: source.multi_agent } : {}),
    ...(source.delegation !== undefined ? { delegation: source.delegation } : {}),
    ...(source.reasoning !== undefined ? { reasoning: source.reasoning } : {}),
    ...(source.service_tier !== undefined ? { service_tier: source.service_tier } : {}),
    ...(source.text !== undefined ? { text: source.text } : {}),
  })
  const sourceIcon = source.metadata?.icon
  const sourceColor = source.metadata?.color
  const row = profile({
    id: agent.id,
    owner,
    sourceId: source.id,
    name: agent.name ?? 'Bot',
    description: agent.description ?? null,
    handle,
    greeting: input.greeting ?? null,
    socialPrompt: input.social_prompt ?? null,
    ...(sourceIcon !== undefined ? { icon: sourceIcon } : {}),
    ...(sourceColor !== undefined ? { color: sourceColor } : {}),
  })
  return store.bots.create(owner, row)
}

/** @throws BotInputError when a supplied avatar value is outside the shared agent allow-list. */
function validateAvatarPatch(patch: BotUpdate): void {
  if (patch.icon !== undefined && !AGENT_ICON_NAMES.includes(patch.icon)) {
    throw new BotInputError(`icon must be one of: ${AGENT_ICON_NAMES.join(', ')}`)
  }
  if (patch.color !== undefined && !AGENT_COLOR_NAMES.includes(patch.color)) {
    throw new BotInputError(`color must be one of: ${AGENT_COLOR_NAMES.join(', ')}`)
  }
}

/** Validates every writable field again for callers that bypass the HTTP body parser. */
function validateBotPatch(patch: BotUpdate): void {
  for (const field of ['name', 'handle', 'icon', 'color'] as const) {
    const value: unknown = patch[field]
    if (value !== undefined && typeof value !== 'string') throw new BotInputError(`${field} must be a string`)
  }
  for (const field of ['greeting', 'social_prompt'] as const) {
    const value: unknown = patch[field]
    if (value !== undefined && value !== null && typeof value !== 'string') throw new BotInputError(`${field} must be a string or null`)
  }
  if (patch.presence !== undefined && !PRESENCES.has(patch.presence)) {
    throw new BotInputError('presence must be available, working, needs_you or paused')
  }
  if (patch.contact_scope !== undefined && patch.contact_scope !== null
    && (!Array.isArray(patch.contact_scope) || !patch.contact_scope.every(value => typeof value === 'string'))) {
    throw new BotInputError('contact_scope must be null or an array of bot ids')
  }
  if (patch.environment_id !== undefined && patch.environment_id !== null && typeof patch.environment_id !== 'string') {
    throw new BotInputError('environment_id must be a string or null')
  }
  validateAvatarPatch(patch)
}

/** @returns the updated profile, or `undefined` for a missing or foreign id. */
export async function updateBotProfile(store: Store, owner: OwnerId, id: string, patch: BotUpdate): Promise<BotProfile | undefined> {
  validateBotPatch(patch)
  const existing = await store.bots.get(owner, id)
  if (existing === undefined) return undefined
  const next: BotProfile = { ...existing, updated_at: now() }
  if (patch.name !== undefined) {
    if (patch.name.trim() === '') throw new BotInputError('name must not be empty')
    if (Buffer.byteLength(patch.name, 'utf8') > NAME_MAX_BYTES) throw new BotInputError(`name must be at most ${String(NAME_MAX_BYTES)} bytes`)
    next.name = patch.name
  }
  if (patch.handle !== undefined) {
    if (!HANDLE.test(patch.handle)) throw new BotInputError('handle must be 1 to 32 lowercase letters, digits, _ or -')
    const used = (await listBots(store, owner)).filter(row => row.id !== id).map(row => row.handle)
    if (used.includes(patch.handle)) throw new BotInputError(`handle "${patch.handle}" is already used by one of your bots`)
    next.handle = patch.handle
  }
  if (patch.greeting !== undefined) {
    if (patch.greeting !== null && Buffer.byteLength(patch.greeting, 'utf8') > GREETING_MAX_BYTES) {
      throw new BotInputError(`greeting must be at most ${String(GREETING_MAX_BYTES)} bytes`)
    }
    next.greeting = patch.greeting
  }
  if (patch.social_prompt !== undefined) {
    if (Buffer.byteLength(patch.social_prompt ?? '', 'utf8') > SOCIAL_PROMPT_MAX) {
      throw new BotInputError(`social_prompt must be at most ${String(SOCIAL_PROMPT_MAX)} bytes`)
    }
    next.social_prompt = patch.social_prompt
  }
  if (patch.presence !== undefined) next.presence = patch.presence
  if (patch.contact_scope !== undefined) {
    if (patch.contact_scope === null) {
      next.contact_scope = null
    } else {
      const known = new Set((await listBots(store, owner)).map(row => row.id))
      if (patch.contact_scope.some(botId => !known.has(botId) || botId === id)) {
        throw new BotInputError('contact_scope must name other bots you own')
      }
      next.contact_scope = [...patch.contact_scope]
    }
  }
  if (patch.environment_id !== undefined) {
    if (patch.environment_id !== null) {
      const environment = await store.environments.get(owner, patch.environment_id)
      if (environment === undefined || environment.provider !== 'sandbox') {
        throw new BotInputError('environment_id must be one of your sandbox environments')
      }
    }
    next.environment_id = patch.environment_id
  }
  if (patch.icon !== undefined) next.icon = patch.icon
  if (patch.color !== undefined) next.color = patch.color
  if (patch.icon !== undefined || patch.color !== undefined) {
    const agent = await store.agents.get(owner, id)
    if (agent === undefined) return undefined
    const metadata = { ...agent.metadata }
    if (patch.icon !== undefined) metadata.icon = patch.icon
    if (patch.color !== undefined) metadata.color = patch.color
    await store.agents.update(owner, id, { ...agent, metadata })
  }
  return store.bots.update(owner, id, next)
}

/** Delete a bot's profile and its copied agent row. @returns whether it existed. */
export async function deleteBot(store: Store, owner: OwnerId, id: string): Promise<boolean> {
  const deleted = await store.bots.delete(owner, id)
  if (deleted) await store.agents.delete(owner, id)
  return deleted
}
