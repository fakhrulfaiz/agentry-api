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
import { validateAppGrants } from '../composio-grants.ts'
import { validateSkillSelection } from '../skills/resolve.ts'
import { validateMountableTools } from '../mount-function-tools.ts'
import { builtinAgent, builtinAgents } from '../builtin-agents.ts'
import { validateBrowserField } from '../mount-browser.ts'
import { validateApprovalFields } from '../approvals/levels.ts'
import { normalizeLearning, validateLearningField } from '../learning-settings.ts'
import { findMaskedSecret, MASKED_SECRET, redactAgentSecrets } from '../redact.ts'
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
  constructor(private readonly host: Pick<GatewayHost, 'builtinSkills' | 'ctx' | 'delegatePresets' | 'hostToolSchemas' | 'requireSession' | 'skillInvalidations' | 'store'>) {}

  async createAgent(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    const body = await readBody(req) as unknown as CreateAgentParams
    if (typeof body.model !== 'string' || body.model === '') {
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
    const skillsError = this.validateAgentExtensions(body)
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
    const builtins = query.after === undefined ? builtinAgents(this.defaultModelName()) : []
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
    const builtin = builtinAgent(agentId, this.defaultModelName())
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
    const body = await readBody(req) as unknown as UpdateAgentParams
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
    const skillsError = this.validateAgentExtensions(body)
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
  validateAgentExtensions(body: { skills?: unknown; apps?: unknown; send_policy?: unknown; approval_mode?: unknown; always_allow?: unknown; browser?: unknown; learning?: unknown }): string | undefined {
    const policy = body.send_policy
    if (policy !== undefined && policy !== null && policy !== 'ask' && policy !== 'auto') return 'send_policy must be "ask", "auto", or null'
    const approvalError = validateApprovalFields(body)
    if (approvalError !== undefined) return approvalError
    const browserError = validateBrowserField(body.browser)
    if (browserError !== undefined) return browserError
    const learningError = validateLearningField(body.learning)
    if (learningError !== undefined) return learningError
    return this.validateSkills(body.skills) ?? validateAppGrants(body.apps)
  }
}
