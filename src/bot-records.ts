/**
 * Bot profiles and the one predicate that marks an agent row as a bot.
 *
 * A bot is a separate agent row copied from a saved agent, not an alias of it.
 * The source is never changed. `metadata.kind = 'bot'` is the single marker;
 * every agent listing and picker must filter with `isBotAgent`.
 */

import type { OwnerId } from './auth/authenticator.ts'
import { cleanAlwaysAllow, validateApprovalFields } from './approvals/levels.ts'
import { AGENT_COLOR_NAMES, AGENT_ICON_NAMES } from './agent-avatar.ts'
import { AGENTRY_BOT_HANDLE, AGENTRY_BOT_ID, BOT_KIND, isBotAgent } from './agent-kind.ts'
import { createSavedAgent } from './agent-service.ts'
import type { Store } from './store/store.ts'
import type { BotComputer, BotComputerKind, BotMascotBody, BotMascotFace, BotMascotTexture, BotPresence, BotProfile, BotUpdate } from './types.ts'

export { BOT_KIND, isBotAgent } from './agent-kind.ts'

/** @returns whether a bot id is the crowned Agentry bot. */
export function isCrownedBot(id: string): boolean { return id === AGENTRY_BOT_ID }

const HANDLE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const SOCIAL_PROMPT_MAX = 2_000
const NAME_MAX_BYTES = 120
const GREETING_MAX_BYTES = 500
const BOT_LIMIT = 100
export const BOT_COMPUTER_KINDS: readonly BotComputerKind[] = ['own', 'desktop', 'shared', 'sandbox', 'server']
const PRESENCES: ReadonlySet<string> = new Set<BotPresence>(['available', 'working', 'needs_you', 'paused'])
export const BOT_MASCOT_BODIES: readonly BotMascotBody[] = ['pointer', 'orb', 'tile', 'capsule', 'drop', 'prism', 'comet',
  'ghost', 'cat', 'bunny', 'bear', 'cloud', 'star', 'flower', 'cookie', 'heart', 'droid', 'egg', 'hexagon', 'sprout', 'mushroom', 'gem', 'pebble']
export const BOT_MASCOT_FACES: readonly BotMascotFace[] = ['friendly', 'curious', 'focused', 'sleepy', 'playful', 'calm', 'wink', 'surprised', 'thoughtful',
  'happy', 'laughing', 'cool', 'cheeky', 'smirk', 'shy', 'determined', 'grumpy', 'dreamy', 'starry', 'smitten', 'pixel', 'cyclops']

export const BOT_MASCOT_TEXTURES: readonly BotMascotTexture[] = ['glossy', 'plush', 'clay', 'metal', 'spots', 'stripes']

/** What the owner may change on the crowned Agentry bot; the rest of it is ours. */
const CROWN_OPEN: ReadonlySet<string> = new Set(['presence', 'computer', 'environment_id', 'approval_mode', 'always_allow', 'record_screen'])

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

/**
 * @returns the bot's computer. Bots made before computers have no stored kind:
 * a set `environment_id` means `sandbox`, none means `server`.
 */
export function botComputerOf(bot: Pick<BotProfile, 'computer_kind' | 'computer_service' | 'environment_id'>): BotComputer {
  const environmentId = bot.environment_id ?? null
  const kind = bot.computer_kind ?? (environmentId === null ? 'server' : 'sandbox')
  const made = kind !== 'server' && kind !== 'sandbox'
  return { kind, environment_id: kind === 'server' ? null : environmentId, ...(made && bot.computer_service !== undefined ? { service_id: bot.computer_service } : {}) }
}

/** @throws BotInputError unless `id` is one of the owner's sandbox environments. */
export async function requireSandboxEnvironment(store: Store, owner: OwnerId, id: string): Promise<void> {
  const environment = await store.environments.get(owner, id)
  if (environment === undefined || (environment.provider !== 'sandbox' && environment.provider !== 'host')) {
    throw new BotInputError('environment_id must be one of your sandbox environments')
  }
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
    computer_kind: 'shared',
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
  const used = new Set([...existing.map(row => row.handle), AGENTRY_BOT_HANDLE])
  const handle = input.handle ?? uniqueHandle(handleFrom(input.name ?? source.name ?? 'bot'), used)
  if (!HANDLE.test(handle)) throw new BotInputError('handle must be 1 to 32 lowercase letters, digits, _ or -')
  if (handle === AGENTRY_BOT_HANDLE) throw new BotInputError('the handle "agentry" is reserved')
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
    ...(source.screen !== undefined ? { screen: source.screen } : {}),
    ...(source.computers !== undefined ? { computers: source.computers } : {}),
    ...(source.learning !== undefined ? { learning: source.learning } : {}),
    ...(source.runs_on !== undefined ? { runs_on: source.runs_on } : {}),
    ...(source.hand_over_coding !== undefined ? { hand_over_coding: source.hand_over_coding } : {}),
    ...(source.host_tools !== undefined ? { host_tools: source.host_tools } : {}),
    ...(source.multi_agent !== undefined ? { multi_agent: source.multi_agent } : {}),
    ...(source.delegation !== undefined ? { delegation: source.delegation } : {}),
    ...(source.reasoning !== undefined ? { reasoning: source.reasoning } : {}),
    ...(source.service_tier !== undefined ? { service_tier: source.service_tier } : {}),
    ...(source.text !== undefined ? { text: source.text } : {}),
    ...(source.preset != null ? { preset: source.preset } : {}),
    ...(source.tool_groups != null ? { tool_groups: source.tool_groups } : {}),
    ...(source.mcp_servers != null ? { mcp_servers: source.mcp_servers } : {}),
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

/** Names offered to new bots, in order; a number follows once they run out. */
const NEW_BOT_NAMES = ['Wren', 'Ember', 'Juniper', 'Sol', 'Pip', 'Nova', 'Fern', 'Otto', 'Marlo', 'Sage']

/** What a bot that has not been set up yet is told. It replaces these with its job once agreed. */
export const NEW_BOT_INSTRUCTIONS = `You are a new bot that has not been set up yet. Your first job is to find out what the user wants you to do and then set yourself up.

1. When the user picks a starting point or describes a job, ask at most three short questions that change how you would do it.
2. Propose a short setup: a name if they want another, a one-line description, your instructions, the apps and tools you need, and any schedule. Wait for their yes.
3. Then change yourself with agent_update using your own id. Write instructions about the job itself, replacing all of this text. For connected apps use apps_list and apps_connect; for an app action you will repeat, find it with apps_tools_search and save it with app_tool_create. For recurring work use the schedule tools. Only say an app is connected after apps_list confirms it. Only promise a Connect button after apps_connect returns one; if that call fails, explain its actual message and do not say the app will be ready after a connection step.
4. Say what you set up in one or two lines, then offer to do the first task.

The user is not technical. Use plain everyday words. Never mention agents, tools, instructions, models, ids, sandboxes or file paths unless they ask; make every technical choice yourself and describe only what you will do for them. Ask one question at a time and offer choices.

Never claim an app is connected or a tool exists without checking. Keep answers short.`

/** Create a bot from nothing: an ordinary agent, marked as a bot, that sets itself up in its chat. */
export async function createBlankBot(store: Store, owner: OwnerId, input: { model: string; name?: string; instructions?: string; description?: string }): Promise<BotProfile> {
  const existing = await listBots(store, owner)
  if (existing.length >= BOT_LIMIT) throw new BotInputError(`bot limit reached (${String(BOT_LIMIT)})`)
  const taken = new Set(existing.map(row => row.name.toLowerCase()))
  const name = input.name?.trim() || NEW_BOT_NAMES.find(candidate => !taken.has(candidate.toLowerCase())) || `Bot ${String(existing.length + 1)}`
  const handle = uniqueHandle(handleFrom(name), new Set([...existing.map(row => row.handle), AGENTRY_BOT_HANDLE]))
  const color = AGENT_COLOR_NAMES[existing.length % AGENT_COLOR_NAMES.length]!
  const description = input.description?.trim() || 'A new bot, not set up yet'
  const agent = await createSavedAgent(store, owner, {
    model: input.model,
    name,
    description,
    instructions: input.instructions?.trim() || NEW_BOT_INSTRUCTIONS,
    metadata: { kind: BOT_KIND, icon: 'sparkles', color },
  })
  return store.bots.create(owner, profile({
    id: agent.id,
    owner,
    sourceId: null,
    name,
    description,
    handle,
    greeting: input.instructions === undefined ? `Hi, I'm ${name}. What would you like me to do?` : `Hi, I'm ${name}.`,
    socialPrompt: null,
    icon: 'sparkles',
    color,
  }))
}

/** @throws BotInputError when a supplied avatar value is outside the shared agent allow-list. */
function validateAvatarPatch(patch: BotUpdate): void {
  if (patch.icon !== undefined && !AGENT_ICON_NAMES.includes(patch.icon)) {
    throw new BotInputError(`icon must be one of: ${AGENT_ICON_NAMES.join(', ')}`)
  }
  if (patch.color !== undefined && !AGENT_COLOR_NAMES.includes(patch.color)) {
    throw new BotInputError(`color must be one of: ${AGENT_COLOR_NAMES.join(', ')}`)
  }
  if (patch.mascot_body !== undefined && !BOT_MASCOT_BODIES.includes(patch.mascot_body)) {
    throw new BotInputError(`mascot_body must be one of: ${BOT_MASCOT_BODIES.join(', ')}`)
  }
  if (patch.mascot_face !== undefined && !BOT_MASCOT_FACES.includes(patch.mascot_face)) {
    throw new BotInputError(`mascot_face must be one of: ${BOT_MASCOT_FACES.join(', ')}`)
  }
  if (patch.mascot_texture !== undefined && !BOT_MASCOT_TEXTURES.includes(patch.mascot_texture)) {
    throw new BotInputError(`mascot_texture must be one of: ${BOT_MASCOT_TEXTURES.join(', ')}`)
  }
}

/** Validates every writable field again for callers that bypass the HTTP body parser. */
function validateBotPatch(patch: BotUpdate): void {
  for (const field of ['name', 'handle', 'icon', 'color', 'mascot_body', 'mascot_face', 'mascot_texture'] as const) {
    const value: unknown = patch[field]
    if (value !== undefined && typeof value !== 'string') throw new BotInputError(`${field} must be a string`)
  }
  for (const field of ['greeting', 'social_prompt'] as const) {
    const value: unknown = patch[field]
    if (value !== undefined && value !== null && typeof value !== 'string') throw new BotInputError(`${field} must be a string or null`)
  }
  if (patch.record_screen !== undefined && typeof patch.record_screen !== 'boolean') throw new BotInputError('record_screen must be true or false')
  const approvalError = validateApprovalFields(patch)
  if (approvalError !== undefined) throw new BotInputError(approvalError)
  if (patch.presence !== undefined && !PRESENCES.has(patch.presence)) {
    throw new BotInputError('presence must be available, working, needs_you or paused')
  }
  if (patch.contact_scope !== undefined && patch.contact_scope !== null
    && (!Array.isArray(patch.contact_scope) || !patch.contact_scope.every(value => typeof value === 'string'))) {
    throw new BotInputError('contact_scope must be null or an array of bot ids')
  }
  if (patch.department_id !== undefined && patch.department_id !== null && typeof patch.department_id !== 'string') {
    throw new BotInputError('department_id must be a string or null')
  }
  if (patch.environment_id !== undefined && patch.environment_id !== null && typeof patch.environment_id !== 'string') {
    throw new BotInputError('environment_id must be a string or null')
  }
  if (patch.computer !== undefined) {
    const computer: unknown = patch.computer
    if (typeof computer !== 'object' || computer === null || Array.isArray(computer)) throw new BotInputError('computer must be an object')
    const { kind, environment_id: environmentId, service_id: serviceId } = computer as { kind?: unknown; environment_id?: unknown; service_id?: unknown }
    if (serviceId !== undefined && typeof serviceId !== 'string') throw new BotInputError('computer.service_id must be a string')
    if (typeof kind !== 'string' || !BOT_COMPUTER_KINDS.some(known => known === kind)) {
      throw new BotInputError(`computer.kind must be one of: ${BOT_COMPUTER_KINDS.join(', ')}`)
    }
    if (environmentId !== undefined && environmentId !== null && typeof environmentId !== 'string') {
      throw new BotInputError('computer.environment_id must be a string or null')
    }
  }
  validateAvatarPatch(patch)
}

/** @returns the updated profile, or `undefined` for a missing or foreign id. */
export async function updateBotProfile(store: Store, owner: OwnerId, id: string, patch: BotUpdate): Promise<BotProfile | undefined> {
  validateBotPatch(patch)
  const existing = await store.bots.get(owner, id)
  if (existing === undefined) return undefined
  if (isCrownedBot(id)) {
    const blocked = Object.keys(patch).filter(key => !CROWN_OPEN.has(key) && (patch as Record<string, unknown>)[key] !== undefined)
    if (blocked.length > 0) throw new BotInputError('Agentry\'s name, look and greeting are fixed; its computer, approvals and tools can be changed')
  }
  const next: BotProfile = { ...existing, updated_at: now() }
  if (patch.name !== undefined) {
    if (patch.name.trim() === '') throw new BotInputError('name must not be empty')
    if (Buffer.byteLength(patch.name, 'utf8') > NAME_MAX_BYTES) throw new BotInputError(`name must be at most ${String(NAME_MAX_BYTES)} bytes`)
    next.name = patch.name
  }
  if (patch.handle !== undefined) {
    if (!HANDLE.test(patch.handle)) throw new BotInputError('handle must be 1 to 32 lowercase letters, digits, _ or -')
    if (patch.handle === AGENTRY_BOT_HANDLE) throw new BotInputError('the handle "agentry" is reserved')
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
  if (patch.record_screen !== undefined) next.record_screen = patch.record_screen
  if (patch.approval_mode !== undefined) next.approval_mode = patch.approval_mode
  if (patch.always_allow !== undefined) next.always_allow = cleanAlwaysAllow(patch.always_allow)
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
  if (patch.department_id !== undefined) {
    if (patch.department_id !== null && await store.botDepartments.get(owner, patch.department_id) === undefined) {
      throw new BotInputError('department_id must be one of your departments')
    }
    next.department_id = patch.department_id
  }
  if (patch.computer !== undefined) {
    const { kind, environment_id: picked, service_id: service } = patch.computer
    delete next.computer_service
    if (kind === 'sandbox') {
      if (typeof picked !== 'string') throw new BotInputError('a sandbox computer needs environment_id')
      await requireSandboxEnvironment(store, owner, picked)
      next.environment_id = picked
    } else if (kind === 'server') {
      next.environment_id = null
    } else {
      // `own` and `desktop` are made on first use. Keep the bot's own computer only when neither the kind nor the
      // service changes; a picked sandbox is never adopted as the bot's own.
      const current = botComputerOf(existing)
      const on = current.service_id ?? (current.environment_id === null ? undefined : (await store.environments.get(owner, current.environment_id))?.provider_metadata['service_id'])
      next.environment_id = current.kind === kind && (service === undefined || on === undefined || on === service) ? current.environment_id : null
      const chosen = service ?? on
      if (chosen !== undefined) next.computer_service = chosen
    }
    next.computer_kind = kind
  } else if (patch.environment_id !== undefined) {
    if (patch.environment_id !== null) await requireSandboxEnvironment(store, owner, patch.environment_id)
    next.environment_id = patch.environment_id
    delete next.computer_service
    next.computer_kind = patch.environment_id === null ? 'server' : 'sandbox'
  }
  if (patch.icon !== undefined) next.icon = patch.icon
  if (patch.color !== undefined) next.color = patch.color
  if (patch.mascot_body !== undefined) next.mascot_body = patch.mascot_body
  if (patch.mascot_face !== undefined) next.mascot_face = patch.mascot_face
  if (patch.mascot_texture !== undefined) next.mascot_texture = patch.mascot_texture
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

/**
 * The one way the server reports what a bot is doing. A bot the owner paused stays paused: only `updateBotProfile`
 * (the owner, or a tool the owner approved) takes it out of that. A missing bot is left alone.
 */
export async function setLivePresence(store: Store, owner: OwnerId, id: string, presence: Exclude<BotPresence, 'paused'>): Promise<void> {
  const bot = await store.bots.get(owner, id)
  if (bot === undefined || bot.presence === 'paused') return
  await store.bots.update(owner, id, { ...bot, presence, updated_at: now() })
}

/**
 * A paused bot starts no work on its own or for others; the owner can still talk to it.
 * @returns the bot's name when `id` is a paused bot, else `undefined` (also for a plain agent's id).
 */
export async function pausedBotName(store: Store, owner: OwnerId, id: string): Promise<string | undefined> {
  const bot = await store.bots.get(owner, id)
  return bot?.presence === 'paused' ? bot.name : undefined
}

/** Delete a bot's profile and its copied agent row. @returns whether it existed. */
export async function deleteBot(store: Store, owner: OwnerId, id: string): Promise<boolean> {
  if (isCrownedBot(id)) throw new BotInputError('Agentry cannot be deleted')
  const deleted = await store.bots.delete(owner, id)
  if (deleted) await store.agents.delete(owner, id)
  return deleted
}

/**
 * After a restart no bot is working: nothing is running that could finish its work.
 * @returns how many bots were set back to `available`.
 */
export async function resetStalePresence(store: Store): Promise<number> {
  const working = await store.workingBots()
  for (const bot of working) await updateBotProfile(store, bot.owner, bot.id, { presence: 'available' })
  return working.length
}
