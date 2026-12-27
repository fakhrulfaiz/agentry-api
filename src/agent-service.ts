/**
 * Saved-agent create and update shared by the model-facing agent tools. It
 * calls the same validators and record helpers as the `/agents` routes, so
 * both paths accept and reject the same input.
 */

import { CODING_TOOL_IDS } from './coding/adapter.ts'
import { descriptionOf, DESCRIPTION_MAX } from './agent-description.ts'
import { materializeAgent, updatedAgent } from './agent-records.ts'
import { BOT_KIND, getSavedAgent, isBotAgent, CROWN_AGENT_SETTINGS, isCrownedAgent, listSavedAgents } from './agent-kind.ts'
import type { OwnerId } from './auth/authenticator.ts'
import { AGENT_COLOR_NAMES, AGENT_ICON_NAMES } from './agent-avatar.ts'
import { validateAppGrants } from './composio-grants.ts'
import { validateHostTools } from './host-tools.ts'
import { validateMountableTools } from './mount-function-tools.ts'
import { validateMcpServerIds } from './mcp-servers.ts'
import type { Store } from './store/store.ts'
import type { AgentDelegation, AgentSkillSelection, CreateAgentParams, OAIAgent, UpdateAgentParams } from './types.ts'

/** Most saved agents one owner may have. */
export const AGENT_LIMIT = 100
export const NAME_MAX = 80
export const INSTRUCTIONS_MAX = 20_000
export const MAX_SUBAGENTS = 8
/** Tools that write agents; a created agent never gets them unless the owner's agent already allowed them. */
export const AGENT_WRITE_TOOLS = ['agent_create', 'agent_update'] as const
const APP_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** What the model may set on an agent. Wire tools, credentials and URLs are deliberately absent. */
export interface AgentInput {
  name: string
  /** One-line summary shown on cards and offered to a delegating agent. */
  description?: string
  /** Saved agents this one may delegate to. */
  delegation?: AgentDelegation
  instructions?: string
  model?: string
  /** Host tool names to allow; must be tools the calling session can see. */
  toolsAllow?: string[]
  /** Most subagents at once; absent leaves subagents as they are. */
  subagents?: number
  /** Composio app slugs the agent may use (each with all its tools); clamped to the caller's own grant. */
  apps?: string[]
  /** Avatar icon name (`AGENT_ICON_NAMES`), saved as `metadata.icon`. */
  icon?: string
  /** Avatar colour (`AGENT_COLOR_NAMES`), saved as `metadata.color`. */
  color?: string
  /** Skill selection; checked against the built-ins and the owner's library by the caller. */
  skills?: AgentSkillSelection
}

/** A rejected input, with a message the model can act on. */
export class AgentInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AgentInputError'
  }
}

/** @returns an error when a description is present but not one short line. */
function validateDescription(description: string | undefined): string | undefined {
  if (description === undefined) return undefined
  if (description.trim() === '') return 'description must not be empty'
  if (/\r|\n/u.test(description)) return 'description must be one line'
  if (description.length > DESCRIPTION_MAX) return `description must be at most ${String(DESCRIPTION_MAX)} characters`
  return undefined
}

/** @returns an error when the delegation setting is not one of the three modes with valid ids. */
function validateDelegationShape(delegation: AgentDelegation): string | undefined {
  if (!['any', 'choose', 'off'].includes(delegation.mode)) return 'delegation.mode must be any, choose or off'
  if (!Array.isArray(delegation.agent_ids) || delegation.agent_ids.some(id => typeof id !== 'string' || id === '')) {
    return 'delegation.agent_ids must be a list of saved agent ids'
  }
  return undefined
}

/**
 * @param input - fields from a tool call; absent fields are not checked.
 * @param visibleTools - Host tool names the calling session can see.
 * @returns an error message, or `undefined` when the input is valid.
 */
export function validateAgentInput(input: Partial<AgentInput>, visibleTools: ReadonlySet<string>): string | undefined {
  const { name, description, delegation, instructions, toolsAllow, apps, subagents, icon, color } = input
  if (icon !== undefined && !AGENT_ICON_NAMES.includes(icon)) return `icon must be one of: ${AGENT_ICON_NAMES.join(', ')}`
  if (color !== undefined && !AGENT_COLOR_NAMES.includes(color)) return `color must be one of: ${AGENT_COLOR_NAMES.join(', ')}`
  if (name !== undefined && (name.trim() === '' || name.length > NAME_MAX)) return `name must be 1 to ${NAME_MAX} characters`
  const descriptionError = validateDescription(description)
  if (descriptionError !== undefined) return descriptionError
  if (delegation !== undefined) {
    const error = validateDelegationShape(delegation)
    if (error !== undefined) return error
  }
  if (instructions !== undefined && instructions.length > INSTRUCTIONS_MAX) return `instructions must be at most ${INSTRUCTIONS_MAX} characters`
  for (const tool of toolsAllow ?? []) {
    if (tool.startsWith('agent_')) return `${tool} cannot be given to an agent`
    if (!visibleTools.has(tool)) return `${tool} is not a tool available in this chat; call agent_tools to see the choices`
  }
  for (const app of apps ?? []) if (!APP_SLUG.test(app)) return `app "${app}" is not a valid app name (lowercase letters, digits, _ or -)`
  if (subagents !== undefined && (!Number.isInteger(subagents) || subagents < 1 || subagents > MAX_SUBAGENTS)) {
    return `subagents must be a whole number from 1 to ${MAX_SUBAGENTS}`
  }
  return undefined
}

/**
 * Map tool input to agent fields. With `existing`, fields the input does not mention keep their values.
 * @param input - validated input with the model already resolved by the caller.
 * @param existing - the stored agent being updated.
 */
export function toAgentParams(input: Omit<AgentInput, 'model'> & { model: string | null }, existing?: OAIAgent): CreateAgentParams {
  const allowed = existing?.host_tools?.allow ?? []
  const deny = [...new Set([...(existing?.host_tools?.deny ?? []), ...AGENT_WRITE_TOOLS.filter((t) => !allowed.includes(t))])]
  const allow = input.toolsAllow !== undefined && input.toolsAllow.length > 0 ? input.toolsAllow : existing?.host_tools?.allow
  const metadata = { ...existing?.metadata }
  // Grants replace the legacy `metadata.connectors` hint.
  if (input.apps !== undefined) delete metadata.connectors
  if (input.icon !== undefined) metadata.icon = input.icon
  if (input.color !== undefined) metadata.color = input.color
  const multi = input.subagents !== undefined ? { enabled: true, max_concurrent_subagents: input.subagents } : existing?.multi_agent
  return {
    model: input.model,
    name: input.name,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.delegation !== undefined ? { delegation: input.delegation } : {}),
    instructions: input.instructions ?? existing?.instructions ?? null,
    metadata,
    host_tools: { ...(allow && allow.length > 0 ? { allow } : {}), deny },
    ...(input.apps !== undefined ? { apps: Object.fromEntries(input.apps.map(slug => [slug, 'all' as const])) } : {}),
    ...(input.skills !== undefined ? { skills: input.skills } : {}),
    ...(multi ? { multi_agent: multi } : {}),
  }
}

/**
 * Validate a create or update payload, including ids in a Choose delegation list.
 * @param params - wire fields.
 * @param owner - the owner whose agents may be named.
 * @param store - the agent store.
 * @throws AgentInputError for invalid fields or an id the owner cannot see.
 */
export async function validateAgentParams(params: CreateAgentParams | UpdateAgentParams, owner: OwnerId, store: Store): Promise<void> {
  const descriptionError = validateDescription(params.description)
  if (descriptionError !== undefined) throw new AgentInputError(descriptionError)
  const serversError = await validateMcpServerIds(store, owner, params.mcp_servers)
  if (serversError !== undefined) throw new AgentInputError(serversError)
  if (params.delegation === undefined) return
  const shapeError = validateDelegationShape(params.delegation)
  if (shapeError !== undefined) throw new AgentInputError(shapeError)
  for (const id of params.delegation.agent_ids) {
    // A coding tool is not a saved agent: it stands in the list by its fixed id.
    if ((CODING_TOOL_IDS as readonly string[]).includes(id)) continue
    if (await getSavedAgent(store, owner, id) === undefined) throw new AgentInputError(`delegation.agent_ids: agent "${id}" is not one of your saved agents`)
  }
}

function check(params: CreateAgentParams | UpdateAgentParams): void {
  const toolError = params.tools != null ? validateMountableTools(params.tools) : undefined
  if (toolError) throw new AgentInputError(toolError)
  const appsError = validateAppGrants(params.apps)
  if (appsError) throw new AgentInputError(appsError)
  const hostError = validateHostTools(params.host_tools)
  if (hostError) throw new AgentInputError(hostError)
}

/** @throws AgentInputError when the owner is at the limit or a field is invalid. */
export async function createSavedAgent(store: Store, owner: OwnerId, params: CreateAgentParams): Promise<OAIAgent> {
  check(params)
  await validateAgentParams(params, owner, store)
  // Like update: an omitted description falls back to metadata.description or the first instruction line.
  if (descriptionOf({ description: params.description, metadata: params.metadata ?? {}, instructions: params.instructions ?? null }) === '') throw new AgentInputError('description must not be empty')
  const page = await listSavedAgents(store, owner, { limit: AGENT_LIMIT })
  if (page.data.length >= AGENT_LIMIT || page.has_more) throw new AgentInputError(`agent limit reached (${AGENT_LIMIT}); delete one on the Agents page first`)
  return store.agents.create(owner, materializeAgent(params))
}

/** @returns the updated agent, or `undefined` when the owner has no such agent. */
export async function updateSavedAgent(store: Store, owner: OwnerId, id: string, params: UpdateAgentParams): Promise<OAIAgent | undefined> {
  check(params)
  await validateAgentParams(params, owner, store)
  const existing = await store.agents.get(owner, id)
  if (existing === undefined) return undefined
  // The crown's name, brief and tool list are Agentry's own; how it works is the owner's choice.
  if (isCrownedAgent(existing) && Object.keys(params).some(key => !CROWN_AGENT_SETTINGS.includes(key as never))) {
    throw new AgentInputError('Agentry\'s name, instructions and tool list are fixed; its model, apps, skills, tool groups and the like can be changed')
  }
  if (params.app_tool_groups != null && !isCrownedAgent(existing)) throw new AgentInputError('app_tool_groups is only for Agentry; use tool_groups')
  const replacement = updatedAgent(existing, params)
  if (descriptionOf(replacement) === '') throw new AgentInputError('description must not be empty')
  if (!isBotAgent(existing)) return store.agents.update(owner, id, replacement)
  // A bot stays a bot whatever the update sends, and its contact card follows the agent.
  const updated = await store.agents.update(owner, id, { ...replacement, metadata: { ...replacement.metadata, kind: BOT_KIND } })
  const card = updated === undefined ? undefined : await store.bots.get(owner, id)
  if (updated !== undefined && card !== undefined) {
    await store.bots.update(owner, id, {
      ...card,
      name: updated.name ?? card.name,
      description: updated.description ?? card.description,
      ...(typeof updated.metadata?.icon === 'string' ? { icon: updated.metadata.icon } : {}),
      ...(typeof updated.metadata?.color === 'string' ? { color: updated.metadata.color } : {}),
      updated_at: Math.floor(Date.now() / 1000),
    })
  }
  return updated
}
