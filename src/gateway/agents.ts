/**
 * Saved agents CRUD and the host tool catalog.
 *
 * Moved out of `gateway.ts` unchanged; `host` is the gateway's closures (`GatewayHost`).
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-llm'
import { AgentInputError, createSavedAgent, updateSavedAgent, validateAgentParams } from '../agent-service.ts'
import { isBotAgent, isCrownedAgent, listSavedAgents } from '../agent-kind.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { badRequest, json, listQuery, notFound, readBody, routeParam, writeRequestError } from '../http.ts'
import { validateHostTools } from '../host-tools.ts'
import { validateToolFields } from '../tool-presets.ts'
import { validateAppGrants } from '../composio-grants.ts'
import { validateSkillSelection } from '../skills/resolve.ts'
import { validateMountableTools } from '../mount-function-tools.ts'
import { builtinAgent, builtinAgents } from '../builtin-agents.ts'
import { validateBrowserField } from '../mount-browser.ts'
import { validateComputersField } from '../computers/computers.ts'
import { validateBrainField, validateHandOverField } from '../coding/hand-over.ts'
import { validateApprovalFields } from '../approvals/levels.ts'
import { normalizeLearning, validateLearningField } from '../learning-settings.ts'
import { findMaskedSecret, MASKED_SECRET, redactAgentSecrets } from '../redact.ts'
import { mcpToolsFrom } from '../mount-mcp-tools.ts'
import { McpServerInputError, createServer, serverWire, serversForMount, testTransport } from '../mcp-servers.ts'
import { configOf } from '../session-resource.ts'
import type { CreateAgentParams, OAIAgent, OAIHostToolsConfig, UpdateAgentParams } from '../types.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import type { GatewayHost } from './host.ts'

/**
 * Hide Host catalog rows outside a session's saved `host_tools` mask.
 * @param rows - full catalog.
 * @param hostTools - allow and deny lists from the session agent.
 */
function maskHostCatalog<T extends { name: string }>(
  rows: T[],
  hostTools: OAIHostToolsConfig | null | undefined,
): T[] {
  if (!hostTools) return rows
  let out = rows
  if (hostTools.allow !== undefined && hostTools.allow !== null && hostTools.allow.length > 0) {
    const allow = new Set(hostTools.allow)
    out = out.filter(row => allow.has(row.name))
  }
  if (hostTools.deny !== undefined && hostTools.deny !== null && hostTools.deny.length > 0) {
    const deny = new Set(hostTools.deny)
    out = out.filter(row => !deny.has(row.name))
  }
  return out
}

/** The agent with its `learning_pending` count (always present on a saved agent). */
function withPending(agent: OAIAgent, pending: Record<string, number>): OAIAgent {
  return { ...agent, learning_pending: pending[agent.id] ?? 0 }
}

/** Saved agents CRUD and the host tool catalog. */
export class AgentRoutes {
  constructor(private readonly host: Pick<GatewayHost, 'mayRunHere' | 'features' | 'builtinSkills' | 'composio' | 'toolsConfig' | 'ctx' | 'delegatePresets' | 'hostToolSchemas' | 'outside' | 'requireSession' | 'skillInvalidations' | 'store' | 'vault'>) {}

  async createAgent(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    const body = await this.#settled(res, await readBody(req) as unknown as CreateAgentParams, undefined)
    if (body === undefined) return
    if (body.runs_on == null && (typeof body.model !== 'string' || body.model === '')) {
      badRequest(res, 'Field "model" is required')
      return
    }
    const toolError = validateMountableTools(body.tools ?? [])
    if (toolError) {
      badRequest(res, toolError)
      return
    }
    const hostToolsError = validateHostTools(body.host_tools)
    if (hostToolsError) {
      badRequest(res, hostToolsError)
      return
    }
    const skillsError = this.validateAgentExtensions(body) ?? await validateToolFields(this.host.store, owner, this.host.toolsConfig, body)
    if (skillsError) {
      badRequest(res, skillsError)
      return
    }
    if (body.learning !== undefined) body.learning = normalizeLearning(body.learning)
    try {
      await validateAgentParams(body, owner, this.host.store)
      json(res, 200, withPending(redactAgentSecrets(await createSavedAgent(this.host.store, owner, body)), await this.learningPending(owner)))
    } catch (error) {
      if (!(error instanceof AgentInputError)) throw error
      badRequest(res, error.message)
    }
  }

  async listAgents(res: ServerResponse, url: URL, owner: OwnerId): Promise<void> {
    const query = listQuery(url)
    const page = await listSavedAgents(this.host.store, owner, query)
    // Built-in agents lead the first page (they have no cursor position).
    const builtins = query.after === undefined ? builtinAgents(this.defaultModelName(), this.host.features) : []
    const pending = await this.learningPending(owner)
    const saved = page.data.map(agent => withPending(redactAgentSecrets(agent), pending))
    json(res, 200, { ...page, data: [...builtins, ...saved] })
  }

  /** The deployment's default model name (built-in agents use it). */
  defaultModelName(): string {
    return String(this.host.ctx.agentDefaultModel.currentSelection().model)
  }

  /** Host tool names (the `GET /agents/tools` catalog). */
  async hostToolCatalog(): Promise<ReadonlySet<string>> {
    return new Set((await this.host.hostToolSchemas()).map(schema => schema.name))
  }

  /** Answers 409 `agent_built_in` and returns true when `agentId` is a built-in agent. */
  refuseBuiltin(res: ServerResponse, agentId: string): boolean {
    if (builtinAgent(agentId, '') === undefined) return false
    writeRequestError(res, new AgentsApiRequestError(`Agent "${agentId}" is built in and cannot be changed or deleted`, 409, 'agent_built_in'))
    return true
  }

  /** @returns true when `agentId` is a bot, which is deleted through `/bots`, not here. */
  async refuseBot(res: ServerResponse, owner: OwnerId, agentId: string): Promise<boolean> {
    const agent = await this.host.store.agents.get(owner, agentId)
    if (agent === undefined || !isBotAgent(agent)) return false
    if (isCrownedAgent(agent)) {
      writeRequestError(res, new AgentsApiRequestError(`Agent "${agentId}" is the crowned Agentry bot and cannot be changed`, 409, 'agent_crowned'))
      return true
    }
    notFound(res, `Agent "${agentId}" not found`)
    return true
  }

  async listHostTools(res: ServerResponse, url: URL, owner: OwnerId): Promise<void> {
    const sessionId = url.searchParams.get('session_id')
    const schemas = await this.host.hostToolSchemas()
    let data = schemas.map(schema => ({
      name: schema.name,
      description: schema.description,
      parameters: schema.parameters,
      source: 'host' as const,
    }))
    if (sessionId) {
      const row = await this.host.requireSession(res, owner, sessionId)
      if (!row) return
      data = maskHostCatalog(data, configOf(row).agent.host_tools)
    }
    json(res, 200, { object: 'list', data })
  }

  async getAgent(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agentId = routeParam(params, 'agent_id')
    const builtin = builtinAgent(agentId, this.defaultModelName(), this.host.features)
    if (builtin) {
      json(res, 200, builtin)
      return
    }
    // A bot is an agent: reading and editing it works here; listings leave it out.
    const agent = await this.host.store.agents.get(owner, agentId)
    if (!agent) {
      notFound(res, `Agent "${agentId}" not found`)
      return
    }
    json(res, 200, withPending(redactAgentSecrets(agent), await this.learningPending(owner)))
  }

  /** Learned notes and skills waiting for review, by agent id (agents with none are absent). */
  async learningPending(owner: OwnerId): Promise<Record<string, number>> {
    const counts = await this.host.store.agentNotes.pendingByAgent(owner)
    for (const row of await this.host.store.skills.list(owner, { scope: 'agent', status: 'pending_review' })) {
      if (row.source === 'chat' && row.agent_id !== null) counts[row.agent_id] = (counts[row.agent_id] ?? 0) + 1
    }
    return counts
  }

  async updateAgent(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agentId = routeParam(params, 'agent_id')
    if (this.refuseBuiltin(res, agentId)) return
    const body = await this.#settled(res, await readBody(req) as unknown as UpdateAgentParams, await this.host.store.agents.get(owner, agentId))
    if (body === undefined) return
    if (body.tools !== undefined && body.tools !== null) {
      const toolError = validateMountableTools(body.tools)
      if (toolError) {
        badRequest(res, toolError)
        return
      }
      const masked = findMaskedSecret(body.tools)
      if (masked !== undefined) {
        badRequest(res, `${masked} is the redacted placeholder "${MASKED_SECRET}"; send the real value or omit "tools" to keep the stored ones`)
        return
      }
    }
    if (body.host_tools !== undefined) {
      const hostToolsError = validateHostTools(body.host_tools)
      if (hostToolsError) {
        badRequest(res, hostToolsError)
        return
      }
    }
    const skillsError = this.validateAgentExtensions(body) ?? await validateToolFields(this.host.store, owner, this.host.toolsConfig, body)
    if (skillsError) {
      badRequest(res, skillsError)
      return
    }
    if (body.learning !== undefined) body.learning = normalizeLearning(body.learning)
    let updated
    try {
      await validateAgentParams(body, owner, this.host.store)
      updated = await updateSavedAgent(this.host.store, owner, agentId, body)
    } catch (error) {
      if (!(error instanceof AgentInputError)) throw error
      badRequest(res, error.message)
      return
    }
    if (updated === undefined) {
      notFound(res, `Agent "${agentId}" not found`)
      return
    }
    this.host.skillInvalidations.invalidate(owner)
    await this.host.delegatePresets?.evictAgent(agentId)
    json(res, 200, withPending(redactAgentSecrets(updated), await this.learningPending(owner)))
  }

  /** The fields with `runs_on` and `model` settled, or `undefined` after a 400 for a choice that cannot be. */
  async #settled<T extends CreateAgentParams | UpdateAgentParams>(res: ServerResponse, body: T, existing: OAIAgent | undefined): Promise<T | undefined> {
    try {
      return await this.host.outside.settle(body, existing, () => this.defaultModelName())
    } catch (error: unknown) {
      if (!(error instanceof AgentsApiRequestError)) throw error
      writeRequestError(res, error)
      return undefined
    }
  }

  /** The saved agent MCP servers may be added to or removed from, or an error answer (built-in agents and bots: 400). */
  async #editableAgent(res: ServerResponse, owner: OwnerId, agentId: string): Promise<OAIAgent | undefined> {
    if (builtinAgent(agentId, '') !== undefined) {
      badRequest(res, `Agent "${agentId}" is built in; its MCP servers cannot be changed`)
      return undefined
    }
    const agent = await this.host.store.agents.get(owner, agentId)
    if (agent === undefined) {
      notFound(res, `Agent "${agentId}" not found`)
      return undefined
    }
    if (isBotAgent(agent)) {
      badRequest(res, 'A bot\'s MCP servers cannot be changed here')
      return undefined
    }
    return agent
  }

  private async saveTools(res: ServerResponse, owner: OwnerId, agentId: string, tools: OAIAgent['tools']): Promise<void> {
    let updated
    try {
      updated = await updateSavedAgent(this.host.store, owner, agentId, { tools })
    } catch (error) {
      if (!(error instanceof AgentInputError)) throw error
      badRequest(res, error.message)
      return
    }
    if (updated === undefined) {
      notFound(res, `Agent "${agentId}" not found`)
      return
    }
    this.host.skillInvalidations.invalidate(owner)
    await this.host.delegatePresets?.evictAgent(agentId)
    json(res, 200, withPending(redactAgentSecrets(updated), await this.learningPending(owner)))
  }

  /**
   * `POST /agents/{agent_id}/mcp_servers`: add one MCP server to a saved agent. It is made in the owner's registry
   * (`/agents/mcp_servers`) and attached by id, so it also shows on the Plugins page. The answer is the updated agent
   * plus `mcp_server`, the registry entry.
   */
  async addMcpServer(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agentId = routeParam(params, 'agent_id')
    const agent = await this.#editableAgent(res, owner, agentId)
    if (agent === undefined) return
    const body = await readBody(req)
    const label = body['server_label']
    const attached = (await serversForMount(this.host.store, owner, agent.mcp_servers)).records
    if (typeof label === 'string' && (mcpToolsFrom(agent.tools).some(existing => existing.server_label === label) || attached.some(existing => existing.server_label === label))) {
      badRequest(res, `This agent already has an MCP server named "${label}"`)
      return
    }
    let entry
    try {
      entry = await createServer(this.host.store, owner, body, [this.host.composio.serverLabel.toLowerCase()])
    } catch (error) {
      if (!(error instanceof McpServerInputError)) throw error
      if (error.status === 409) writeRequestError(res, new AgentsApiRequestError(error.message, 409, 'mcp_server_label_taken'))
      else badRequest(res, error.message)
      return
    }
    let updated
    try {
      updated = await updateSavedAgent(this.host.store, owner, agentId, { mcp_servers: [...(agent.mcp_servers ?? []), entry.id] })
    } catch (error) {
      await this.host.store.mcpServers.delete(owner, entry.id)
      if (!(error instanceof AgentInputError)) throw error
      badRequest(res, error.message)
      return
    }
    if (updated === undefined) {
      await this.host.store.mcpServers.delete(owner, entry.id)
      notFound(res, `Agent "${agentId}" not found`)
      return
    }
    this.host.skillInvalidations.invalidate(owner)
    await this.host.delegatePresets?.evictAgent(agentId)
    json(res, 200, { ...withPending(redactAgentSecrets(updated), await this.learningPending(owner)), mcp_server: serverWire(entry, [{ id: agentId, name: updated.name ?? agentId, kind: 'agent' }]) })
  }

  /**
   * `DELETE /agents/{agent_id}/mcp_servers/{server_label}`: remove one MCP server from a saved agent: an inline one is
   * deleted, a registry one is detached (it stays in the registry for other agents).
   */
  async removeMcpServer(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agentId = routeParam(params, 'agent_id')
    const label = routeParam(params, 'server_label')
    const agent = await this.#editableAgent(res, owner, agentId)
    if (agent === undefined) return
    if (mcpToolsFrom(agent.tools).some(tool => tool.server_label === label)) {
      await this.saveTools(res, owner, agentId, agent.tools.filter(tool => !(tool.type === 'mcp' && tool.server_label === label)))
      return
    }
    const registry = (await serversForMount(this.host.store, owner, agent.mcp_servers)).records.find(record => record.server_label === label)
    if (registry === undefined) {
      notFound(res, `Agent "${agentId}" has no MCP server named "${label}"`)
      return
    }
    const updated = await updateSavedAgent(this.host.store, owner, agentId, { mcp_servers: (agent.mcp_servers ?? []).filter(id => id !== registry.id) })
    this.host.skillInvalidations.invalidate(owner)
    await this.host.delegatePresets?.evictAgent(agentId)
    json(res, 200, withPending(redactAgentSecrets(updated ?? agent), await this.learningPending(owner)))
  }

  /** `POST /agents/mcp_servers/test`: connect to a server, list its tools, disconnect. Nothing is saved or logged. */
  async testMcpServer(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    const body = await readBody(req)
    const agentId = body['agent_id']
    if (agentId !== undefined && agentId !== null && typeof agentId !== 'string') {
      badRequest(res, 'agent_id must be a string')
      return
    }
    if (typeof agentId === 'string' && builtinAgent(agentId, '') === undefined && await this.host.store.agents.get(owner, agentId) === undefined) {
      notFound(res, `Agent "${agentId}" not found`)
      return
    }
    json(res, 200, await testTransport(this.host.vault, owner, typeof agentId === 'string' ? agentId : undefined, body['transport'], this.host.mayRunHere(owner)))
  }

  async deleteAgent(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const agentId = routeParam(params, 'agent_id')
    if (this.refuseBuiltin(res, agentId) || await this.refuseBot(res, owner, agentId)) return
    if (!await this.host.store.agents.delete(owner, agentId)) {
      notFound(res, `Agent "${agentId}" not found`)
      return
    }
    await this.host.delegatePresets?.evictAgent(agentId)
    json(res, 200, { id: agentId, object: 'agent.deleted', deleted: true })
  }

  /**
   * @param value - a request's `skills` field.
   * @returns an error message, or `undefined` when valid.
   */
  validateSkills(value: unknown): string | undefined {
    return validateSkillSelection(value, new Set(this.host.builtinSkills().map(b => b.name)))
  }

  /**
   * @param body - agent create or update body.
   * @returns an error message for Agentry's extension fields (`skills`, `apps`, `send_policy`, `browser`), or `undefined`.
   */
  validateAgentExtensions(body: { skills?: unknown; apps?: unknown; send_policy?: unknown; approval_mode?: unknown; always_allow?: unknown; hand_over_coding?: unknown; brain?: unknown; browser?: unknown; screen?: unknown; computers?: unknown; learning?: unknown }): string | undefined {
    const policy = body.send_policy
    if (policy !== undefined && policy !== null && policy !== 'ask' && policy !== 'auto') return 'send_policy must be "ask", "auto", or null'
    const approvalError = validateApprovalFields(body)
    if (approvalError !== undefined) return approvalError
    const handOverError = validateHandOverField(body.hand_over_coding)
    if (handOverError !== undefined) return handOverError
    const brainError = validateBrainField(body.brain)
    if (brainError !== undefined) return brainError
    const browserError = validateBrowserField(body.browser)
    if (browserError !== undefined) return browserError
    if (body.screen !== undefined && body.screen !== null && typeof body.screen !== 'boolean') return 'screen must be a boolean or null'
    const computersError = validateComputersField(body.computers)
    if (computersError !== undefined) return computersError
    const learningError = validateLearningField(body.learning)
    if (learningError !== undefined) return learningError
    return this.validateSkills(body.skills) ?? validateAppGrants(body.apps)
  }
}
