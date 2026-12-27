/**
 * Saved-agent record construction. Storage lives in `store/`.
 */

import { AGENTRY_BOT_ID } from './agent-kind.ts'
import { cleanAlwaysAllow } from './approvals/levels.ts'
import { randomUUID } from 'node:crypto'
import { descriptionOf } from './agent-description.ts'
import type { AgentDelegation, CreateAgentParams, OAIAgent, UpdateAgentParams } from './types.ts'

/** Fallback for an agent saved before the delegation setting existed. */
export function defaultDelegation(): AgentDelegation {
  return { mode: 'any', agent_ids: [] }
}

/**
 * Copy optional agent fields that `exactOptionalPropertyTypes` forbids as
 * explicit `undefined` assignments.
 * @param params - create or update fields.
 * @returns spreadable optional properties.
 */
function optionalAgentFields(params: CreateAgentParams | UpdateAgentParams): Pick<OAIAgent, 'multi_agent' | 'delegation' | 'reasoning' | 'service_tier' | 'text' | 'host_tools' | 'skills' | 'apps' | 'send_policy' | 'approval_mode' | 'always_allow' | 'hand_over_coding' | 'brain' | 'runs_on' | 'browser' | 'learning'> {
  return {
    ...(params.multi_agent !== undefined ? { multi_agent: params.multi_agent } : {}),
    ...(params.delegation !== undefined ? { delegation: params.delegation } : {}),
    ...(params.reasoning !== undefined ? { reasoning: params.reasoning } : {}),
    ...(params.service_tier !== undefined ? { service_tier: params.service_tier } : {}),
    ...(params.text !== undefined ? { text: params.text } : {}),
    ...(params.host_tools !== undefined ? { host_tools: params.host_tools } : {}),
    ...(params.skills !== undefined ? { skills: params.skills } : {}),
    ...(params.apps !== undefined ? { apps: params.apps } : {}),
    ...(params.send_policy !== undefined ? { send_policy: params.send_policy } : {}),
    ...(params.approval_mode !== undefined ? { approval_mode: params.approval_mode } : {}),
    ...(params.always_allow !== undefined ? { always_allow: cleanAlwaysAllow(params.always_allow) } : {}),
    ...(params.hand_over_coding !== undefined ? { hand_over_coding: params.hand_over_coding } : {}),
    ...(params.brain !== undefined && params.brain !== 'default' ? { brain: params.brain === null ? null : { tool: params.brain.tool, ...(params.brain.model === undefined ? {} : { model: params.brain.model }) } } : {}),
    ...(params.runs_on !== undefined && params.runs_on !== 'default' ? { runs_on: params.runs_on } : {}),
    ...(params.browser !== undefined ? { browser: params.browser } : {}),
    ...(params.screen !== undefined ? { screen: params.screen } : {}),
    ...(params.computers !== undefined ? { computers: params.computers } : {}),
    ...(params.learning !== undefined ? { learning: params.learning } : {}),
  }
}

/**
 * Build an agent resource without inserting it into the saved-agent list.
 * Session-local inline configurations use this so `GET /v1/agents` stays
 * reserved for `POST /v1/agents`.
 * @param params - create fields; callers must supply `model`.
 * @returns a new agent resource.
 */
export function materializeAgent(params: CreateAgentParams): OAIAgent {
  const now = Math.floor(Date.now() / 1000)
  return {
    id: `agent_${randomUUID().replaceAll('-', '')}`,
    object: 'agent',
    created_at: now,
    updated_at: now,
    name: params.name ?? null,
    description: descriptionOf({ description: params.description, metadata: params.metadata ?? {}, instructions: params.instructions ?? null }),
    instructions: params.instructions ?? null,
    model: params.model,
    metadata: params.metadata ?? {},
    tools: params.tools ?? [],
    delegation: params.delegation ?? defaultDelegation(),
    // A new agent starts with no preset and no group changes (it follows the server default); null means the same.
    ...(params.tool_groups != null && Object.keys(params.tool_groups).length > 0 ? { tool_groups: params.tool_groups } : {}),
    ...(params.preset != null ? { preset: params.preset } : {}),
    ...(params.mcp_servers != null && params.mcp_servers.length > 0 ? { mcp_servers: [...params.mcp_servers] } : {}),
    ...optionalAgentFields(params),
  }
}

/**
 * Merge an update into a saved agent. Omitted fields keep their values;
 * supplied objects replace the field; `null` metadata or tools clear it.
 * @param existing - stored agent.
 * @param params - update fields.
 * @returns the replacement record with a new `updated_at`.
 */
export function updatedAgent(existing: OAIAgent, params: UpdateAgentParams): OAIAgent {
  const { tool_groups: oldGroups, preset: oldPreset, mcp_servers: oldServers, app_tool_groups: oldInApp, ...rest } = existing
  // A sent `tool_groups` replaces the stored overrides (`{}` or `null` clears them, so Reset to preset works);
  // omitted keeps them. `preset: null` returns to the server default.
  const groups = params.tool_groups === undefined ? (oldGroups ?? undefined) : params.tool_groups === null ? undefined : { ...params.tool_groups }
  const preset = params.preset === undefined ? oldPreset : params.preset
  // `{}` is kept here: every group as it comes, and no longer what `tool_groups` says.
  const inApp = params.app_tool_groups === undefined ? oldInApp : params.app_tool_groups
  // A sent `mcp_servers` replaces the stored list (`[]` or `null` clears it); omitted keeps it.
  // Agentry itself keeps `[]` (use none): without a list it uses every add-on that is on.
  const servers = params.mcp_servers === undefined ? oldServers : params.mcp_servers === null ? undefined : [...params.mcp_servers]
  // `brain: 'default'` and `runs_on: 'default'` drop the agent's own choice (see `UpdateAgentParams`); `rest` carries the old one.
  if (params.brain === 'default') delete rest.brain
  if (params.runs_on === 'default') delete rest.runs_on
  return {
    ...rest,
    ...(servers != null && (servers.length > 0 || existing.id === AGENTRY_BOT_ID) ? { mcp_servers: servers } : {}),
    ...(groups !== undefined && Object.keys(groups).length > 0 ? { tool_groups: groups } : {}),
    ...(inApp != null ? { app_tool_groups: { ...inApp } } : {}),
    ...(preset != null ? { preset } : {}),
    updated_at: Math.floor(Date.now() / 1000),
    name: params.name !== undefined ? params.name : existing.name,
    ...(params.description !== undefined ? { description: params.description } : {}),
    instructions: params.instructions !== undefined ? params.instructions : existing.instructions,
    model: params.model !== undefined ? params.model : existing.model,
    metadata: params.metadata === undefined ? existing.metadata : (params.metadata ?? {}),
    tools: params.tools === undefined ? existing.tools : (params.tools ?? []),
    ...optionalAgentFields(params),
  }
}
