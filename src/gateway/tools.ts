/**
 * Tool discovery and Agentry presets:
 *
 * - `GET /agents/tool_groups`: every group with its tools, sizes and the server default per kind of agent.
 * - `GET /agents/{agent_id}/tools`: the tools a new chat with this agent would get, with sizes.
 * - `/agents/presets`: the shipped presets (from server config, read-only) and the owner's own.
 *
 * Agentry presets are not DSH agent presets (`ctx.agentPresets`); they only bundle tool-group modes.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { badRequest, json, notFound, readBody, routeParam, writeRequestError } from '../http.ts'
import { builtinAgent } from '../builtin-agents.ts'
import { grantsAllowNoApps } from '../mount-owner-composio.ts'
import { effectiveGrants } from '../composio-grants.ts'
import { learningOf } from '../learning-settings.ts'
import { groupToolRows, sizeToolList, type CatalogTool } from '../tool-catalog.ts'
import { TOOL_GROUPS, TOOL_KINDS, type ToolGroupModes } from '../tool-groups.ts'
import { planTools, withChatTools } from '../tool-plan.ts'
import { PresetInputError, createOwnerPreset, findPreset, presetModesFor, updateOwnerPreset, validateToolFields } from '../tool-presets.ts'
import type { AgentryPreset, OAIAgent } from '../types.ts'
import type { GatewayHost } from './host.ts'

/** Where the sizes come from, said on every response. */
const ESTIMATOR = 'dsh-token-meter: tool-schema characters / 4, plus framing; a heuristic, not a tokenizer'

/** Tool discovery and preset routes. */
export class ToolRoutes {
  constructor(private readonly host: Pick<GatewayHost, 'store' | 'toolsConfig' | 'ctx' | 'hostToolSchemas' | 'defaultModelName'>) {}

  /** DSH's own tools as the Host lists them, by name. */
  private async hostTools(): Promise<Map<string, CatalogTool>> {
    const out = new Map<string, CatalogTool>()
    try {
      for (const schema of await this.host.hostToolSchemas()) {
        out.set(schema.name, { name: schema.name, description: schema.description, parameters: ((schema as { parameters?: Record<string, unknown> }).parameters ?? {}) })
      }
    } catch {
      // No Host catalog (a profile without presets): DSH's tools are listed without sizes.
    }
    return out
  }

  /** The modes and estimated tool size of a chat's agent (single-session reads). */
  async sessionSummary(owner: OwnerId, agent: OAIAgent): Promise<{ tool_groups: Record<string, 'loaded' | 'off'>; tool_tokens: number }> {
    const plan = await planTools(this.host.store, owner, this.host.toolsConfig, agent)
    const sized = sizeToolList(plan.modes, await this.hostTools(), hiddenByAgent(agent))
    return { tool_groups: plan.modes, tool_tokens: sized.tokens }
  }

  /** `GET /agents/tool_groups`. */
  async listGroups(res: ServerResponse): Promise<void> {
    const host = await this.hostTools()
    const data = TOOL_GROUPS.map((group) => {
      const tools = groupToolRows(group.id, host)
      return {
        id: group.id,
        object: 'agent.tool_group',
        label: group.label,
        summary: group.summary,
        locked: group.locked === true,
        block: group.block,
        modes: ['loaded', 'off'],
        defaults: Object.fromEntries(TOOL_KINDS.map(kind => [kind, this.host.toolsConfig.defaults[kind][group.id] ?? 'loaded'])),
        tools,
        tokens: tools.reduce((sum, tool) => sum + (tool.tokens ?? 0), 0),
      }
    })
    json(res, 200, { object: 'list', data, estimator: ESTIMATOR, default_preset: this.host.toolsConfig.defaultPreset })
  }

  /** `GET /agents/{agent_id}/tools?session_overrides=<json>`. */
  async agentTools(res: ServerResponse, url: URL, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agentId = routeParam(params, 'agent_id')
    const agent = builtinAgent(agentId, this.host.defaultModelName()) ?? await this.host.store.agents.get(owner, agentId)
    if (agent === undefined) {
      notFound(res, `Agent "${agentId}" not found`)
      return
    }
    let overrides: { preset?: string | null; tool_groups?: ToolGroupModes | null } = {}
    const raw = url.searchParams.get('session_overrides')
    if (raw !== null && raw !== '') {
      try {
        overrides = JSON.parse(raw) as typeof overrides
      } catch {
        badRequest(res, 'session_overrides must be JSON: { "preset": "...", "tool_groups": { "<group>": "loaded" | "off" } }')
        return
      }
      if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
        badRequest(res, 'session_overrides must be a JSON object')
        return
      }
      const problem = await validateToolFields(this.host.store, owner, this.host.toolsConfig, overrides)
      if (problem !== undefined) {
        badRequest(res, `session_overrides: ${problem}`)
        return
      }
    }
    const effective = withChatTools(agent, overrides)
    const plan = await planTools(this.host.store, owner, this.host.toolsConfig, effective)
    const hostCatalog = await this.hostTools()
    const sized = sizeToolList(plan.modes, hostCatalog, hiddenByAgent(effective))
    json(res, 200, {
      object: 'agent.tools',
      agent_id: agent.id,
      kind: plan.kind,
      preset: { id: plan.preset.id, name: plan.preset.name },
      groups: TOOL_GROUPS.map(group => ({
        id: group.id,
        mode: plan.modes[group.id],
        source: plan.sources[group.id],
        tokens: sized.tools.filter(tool => tool.group === group.id).reduce((sum, tool) => sum + (tool.tokens ?? 0), 0),
      })),
      tools: sized.tools,
      tokens: sized.tokens,
      estimator: ESTIMATOR,
      note: 'The tools the groups load, in the order they are sent. Tools from the agent\'s own MCP servers and saved app tools are not listed; groups that depend on the agent (apps need grants, learning needs it switched on) list only what the agent can have.',
    })
  }

  /** `GET /agents/presets`. */
  async listPresets(res: ServerResponse, owner: OwnerId): Promise<void> {
    const own = (await this.host.store.agentryPresets.list(owner, { limit: 100, order: 'asc' })).data
    const hostCatalog = await this.hostTools()
    const data = [...this.host.toolsConfig.presets.values(), ...own].map(preset => this.wire(preset, hostCatalog))
    json(res, 200, { object: 'list', data, default_preset: this.host.toolsConfig.defaultPreset, estimator: ESTIMATOR })
  }

  /** `GET /agents/presets/{preset_id}`. */
  async getPreset(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'preset_id')
    const preset = await findPreset(this.host.store, owner, this.host.toolsConfig, id)
    if (preset === undefined) {
      notFound(res, `Preset "${id}" not found`)
      return
    }
    json(res, 200, this.wire(preset, await this.hostTools()))
  }

  /** `POST /agents/presets`. */
  async createPreset(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    try {
      const preset = await createOwnerPreset(this.host.store, owner, await readBody(req))
      json(res, 200, this.wire(preset, await this.hostTools()))
    } catch (error) {
      if (!(error instanceof PresetInputError)) throw error
      badRequest(res, error.message)
    }
  }

  /** `POST /agents/presets/{preset_id}`. */
  async updatePreset(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'preset_id')
    if (this.refuseShipped(res, id)) return
    try {
      const preset = await updateOwnerPreset(this.host.store, owner, id, await readBody(req))
      if (preset === undefined) {
        notFound(res, `Preset "${id}" not found`)
        return
      }
      json(res, 200, this.wire(preset, await this.hostTools()))
    } catch (error) {
      if (!(error instanceof PresetInputError)) throw error
      badRequest(res, error.message)
    }
  }

  /** `DELETE /agents/presets/{preset_id}`. Agents that followed it fall back to the default preset and keep their own changes. */
  async deletePreset(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'preset_id')
    if (this.refuseShipped(res, id)) return
    if (!await this.host.store.agentryPresets.delete(owner, id)) {
      notFound(res, `Preset "${id}" not found`)
      return
    }
    json(res, 200, { id, object: 'agent.preset.deleted', deleted: true })
  }

  /** Answers 409 `preset_built_in` when `id` is a preset shipped in server config. */
  private refuseShipped(res: ServerResponse, id: string): boolean {
    if (!this.host.toolsConfig.presets.has(id)) return false
    writeRequestError(res, new AgentsApiRequestError(`Preset "${id}" is shipped in the server configuration and cannot be changed or deleted`, 409, 'preset_built_in'))
    return true
  }

  /** A preset as sent, with the estimated size of the tools it loads for a plain agent and for a bot. */
  private wire(preset: AgentryPreset, hostCatalog: ReadonlyMap<string, CatalogTool>): AgentryPreset & { tool_tokens: { agent: number; bot: number } } {
    const tokensFor = (kind: 'agent' | 'bot'): number => {
      const modes = Object.fromEntries(TOOL_GROUPS.map(group => [group.id, group.locked === true ? 'loaded' : presetModesFor(preset, kind)[group.id] ?? this.host.toolsConfig.defaults[kind][group.id] ?? 'loaded'])) as Record<string, 'loaded' | 'off'>
      return sizeToolList(modes, hostCatalog).tokens
    }
    return { ...preset, tool_tokens: { agent: tokensFor('agent'), bot: tokensFor('bot') } }
  }
}

/** Tool names an agent's own settings take away from the groups (denied tools, and groups it cannot use). */
function hiddenByAgent(agent: OAIAgent): Set<string> {
  const hidden = new Set(agent.host_tools?.deny ?? [])
  if (grantsAllowNoApps(effectiveGrants(agent))) for (const group of TOOL_GROUPS) if (group.id === 'apps') for (const name of group.tools) if (name.startsWith('mcp__') || name.startsWith('gmail_') || name.startsWith('googlecalendar_')) hidden.add(name)
  if (agent.built_in !== true) {
    const learning = learningOf(agent)
    if (!learning.memory) hidden.add('remember')
    if (!learning.enabled) { hidden.add('learn_skill'); hidden.add('session_search') }
  } else {
    for (const group of TOOL_GROUPS) for (const name of group.tools) if (agent.host_tools?.allow != null && !agent.host_tools.allow.includes(name)) hidden.add(name)
  }
  return hidden
}
