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
import { runsOutside } from '../self-contained.ts'
import { SANDBOX_TOOL_GROUPS } from '../sandbox-tool-cache.ts'
import { BUILTIN_TEMPLATES } from '../environment/builtin-templates.ts'
import { catalogTokens, loadsOnDemand, serversForMount, usableTools, validateMcpServerIds } from '../mcp-servers.ts'
import { normalizeServerName } from '../mount-mcp-tools.ts'
import { agentryAt } from '../agentry-bot.ts'
import { PresetInputError, createOwnerPreset, findPreset, presetModesFor, updateOwnerPreset, validateToolFields } from '../tool-presets.ts'
import type { AgentryPreset, OAIAgent } from '../types.ts'
import type { GatewayHost } from './host.ts'

/** Where the sizes come from, said on every response. */
const ESTIMATOR = 'dsh-token-meter: tool-schema characters / 4, plus framing; a heuristic, not a tokenizer'

/** Tool discovery and preset routes. */
export class ToolRoutes {
  constructor(private readonly host: Pick<GatewayHost, 'features' | 'store' | 'toolsConfig' | 'ctx' | 'hostToolSchemas' | 'defaultModelName' | 'sandboxTools'>) {}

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
    // An outside agent has its own tools: none of Agentry's reach it.
    if (runsOutside(agent)) return { tool_groups: Object.fromEntries(TOOL_GROUPS.map(group => [group.id, 'off' as const])), tool_tokens: 0 }
    const sized = sizeToolList(plan.modes, await this.hostTools(), hiddenByAgent(agent))
    return { tool_groups: plan.modes, tool_tokens: sized.tokens }
  }

  /** `GET /agents/tool_groups`: this API's groups, then the groups sandboxes provide (listing only). */
  async listGroups(res: ServerResponse, owner: OwnerId): Promise<void> {
    const host = await this.hostTools()
    const data: unknown[] = TOOL_GROUPS.map((group) => {
      const tools = groupToolRows(group.id, host)
      return {
        id: group.id,
        object: 'agent.tool_group',
        source: 'agentry',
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
    const templates = [...BUILTIN_TEMPLATES, ...(await this.host.store.templates.list(owner, { limit: 100, order: 'asc' })).data]
    for (const group of SANDBOX_TOOL_GROUPS) {
      const cached = this.host.sandboxTools.get(group.id)
      const tools = cached?.tools ?? []
      data.push({
        id: group.id,
        object: 'agent.tool_group',
        source: 'sandbox',
        label: group.label,
        summary: group.summary,
        locked: false,
        block: 'agent',
        modes: [],
        defaults: {},
        tools,
        tokens: tools.reduce((sum, tool) => sum + (tool.tokens ?? 0), 0),
        images: templates.filter(template => template.provider === 'sandbox' && group.images.includes(template.config.image ?? '')).map(template => template.name),
        note: tools.length === 0 ? group.note : null,
        updated_at: cached?.updated_at ?? null,
      })
    }
    json(res, 200, { object: 'list', data, estimator: ESTIMATOR, default_preset: this.host.toolsConfig.defaultPreset })
  }

  /** `GET /agents/{agent_id}/tools?session_overrides=<json>&place=app`. */
  async agentTools(res: ServerResponse, url: URL, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agentId = routeParam(params, 'agent_id')
    const saved = builtinAgent(agentId, this.host.defaultModelName(), this.host.features) ?? await this.host.store.agents.get(owner, agentId)
    if (saved === undefined) {
      notFound(res, `Agent "${agentId}" not found`)
      return
    }
    // Agentry has other tools behind the Ask Agentry button than in Bot mode.
    const agent = agentryAt(saved, url.searchParams.get('place') ?? undefined)
    let overrides: { preset?: string | null; tool_groups?: ToolGroupModes | null; mcp_servers?: string[] | null } = {}
    const raw = url.searchParams.get('session_overrides')
    if (raw !== null && raw !== '') {
      try {
        overrides = JSON.parse(raw) as typeof overrides
      } catch {
        badRequest(res, 'session_overrides must be JSON: { "preset": "...", "tool_groups": { "<group>": "loaded" | "off" }, "mcp_servers": ["mcps_..."] }')
        return
      }
      if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
        badRequest(res, 'session_overrides must be a JSON object')
        return
      }
      const problem = await validateToolFields(this.host.store, owner, this.host.toolsConfig, overrides) ?? await validateMcpServerIds(this.host.store, owner, overrides.mcp_servers)
      if (problem !== undefined) {
        badRequest(res, `session_overrides: ${problem}`)
        return
      }
    }
    const effective = withChatTools(agent, overrides)
    const plan = await planTools(this.host.store, owner, this.host.toolsConfig, effective)
    // An outside agent has its own tools: none of Agentry's reach it.
    const outside = runsOutside(effective)
    const sized = outside ? { tools: [], tokens: 0 } : sizeToolList(plan.modes, await this.hostTools(), hiddenByAgent(effective))
    // The registry servers this chat would mount (a chat's own list replaces the agent's), in the mount order; their tools come
    // from the entry's last test or mount, so a server never started or tested lists none (`known: false`).
    const servers = outside ? [] : (await serversForMount(this.host.store, owner, overrides.mcp_servers ?? agent.mcp_servers)).records
    const serverGroups = servers.map((record) => {
      const group = `mcp:${record.server_label}`
      const usable = usableTools(record) ?? []
      const onDemand = loadsOnDemand(record)
      const tools = usable.map(tool => ({
        name: `mcp__${normalizeServerName(record.server_label)}__${tool.name}`,
        group,
        description: tool.description,
        tokens: tool.tokens,
      }))
      return { id: group, server_id: record.id, known: record.tools !== null, on_demand: onDemand, tools, tokens: onDemand ? catalogTokens(usable) : tools.reduce((sum, tool) => sum + (tool.tokens ?? 0), 0) }
    })
    const allTools = [...sized.tools, ...serverGroups.flatMap(group => group.tools)]
    json(res, 200, {
      object: 'agent.tools',
      agent_id: agent.id,
      kind: plan.kind,
      preset: { id: plan.preset.id, name: plan.preset.name },
      groups: TOOL_GROUPS.map(group => ({
        id: group.id,
        mode: outside ? 'off' : plan.modes[group.id],
        source: plan.sources[group.id],
        tokens: sized.tools.filter(tool => tool.group === group.id).reduce((sum, tool) => sum + (tool.tokens ?? 0), 0),
      })).concat(serverGroups.map(group => ({ id: group.id, mode: 'loaded' as const, source: 'agent' as const, tokens: group.tokens, server_id: group.server_id, known: group.known, on_demand: group.on_demand } as never))),
      tools: allTools,
      tokens: sized.tokens + serverGroups.reduce((sum, group) => sum + group.tokens, 0),
      estimator: ESTIMATOR,
      note: 'The tools the groups load, in the order they are sent. Tools from the agent\'s inline MCP servers and saved app tools are not listed; registry MCP servers (`mcp_servers`) are, under `mcp:<label>`, from the last test or chat start; groups that depend on the agent (apps need grants, learning needs it switched on) list only what the agent can have.',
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
