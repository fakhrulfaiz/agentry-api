/**
 * Harnesses and custom ACP agents (Agentry extension, owner scoped).
 *
 * - `GET /agents/harnesses`: `HarnessEntry[]` as `{ object: 'list', data }`: Agentry's own loop (`api`, models from the model providers), every coding tool and every outside agent (`self_contained: true`; its id is the `runs_on` value), with where it runs, its models and whether it is available. Never a credential.
 * - `GET /agents/coding-agents`: `{ object: 'list', data: CustomAgent[], secrets_enabled }`, the owner's own ACP agents (never an environment value).
 * - `POST /agents/coding-agents` `{ name, command, args?, env? }`: add one (400 `bad_request`; 409 `too_many_agents`; 501 `secrets_disabled`).
 * - `POST /agents/coding-agents/{id}` `{ name?, command?, args?, env? }`: change one (`env` replaces all variables, a `null` value keeps the stored one).
 * - `DELETE /agents/coding-agents/{id}`.
 * - `POST /agents/coding-agents/{id}/check`: start it on This computer, `initialize`, open one promptless session, answer `{ ok, name?, version?, models?, models_state?, needs_sign_in?, error? }` and keep the answer with the agent.
 * - `POST /agents/coding-tools/{tool}/models` (`?refresh=1`): the models of an installed preset ACP tool (Gemini CLI, OpenCode), found like a Check (initialize + promptless session, under the write fence) and kept in memory per tool for the process; answers `{ ok, models, models_state, needs_sign_in?, error? }` (404 for another tool; a tool not installed answers `ok: false`). A successful answer also feeds `models`/`models_state` of that preset in `GET /agents/harnesses`.
 * - `POST /agents/coding-agents/check` `{ command, args?, env?, id? }`: the same for an agent not saved yet (`id` lets a `null` value take the stored one).
 *
 * Custom agents are offered on This computer only. Each is in `GET /agents/coding-tools` for its owner (`source: 'custom'`, `protocol: 'acp'`, id `custom:<id>`) and runs from a chat like Gemini CLI or OpenCode, under the same write fence; the Check runs under it too.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import type { Route } from '../gateway/types.ts'
import { badRequest, json, notFound, readBody, routeParam } from '../http.ts'
import { SecretsDisabledError } from '../secrets/owner-secrets.ts'
import type { AcpConfiner } from './acp-confine.ts'
import { checkAcpCommand, type AcpCheckInput, type AcpCheckResult } from './acp-check.ts'
import { acpAgent } from './acp-agents.ts'
import { CustomAgents, TooManyAgents, validateCustomAgent } from './custom-agents.ts'
import { buildHarnesses, type CustomHarness, type HarnessModel, type ModelsState } from './harness.ts'
import type { OutsideAgent } from '../self-contained.ts'
import type { CodingTool } from './routes.ts'

export interface HarnessDeps {
  customAgents: CustomAgents
  /** The deployment's coding tools for the owner (the `GET /agents/coding-tools` data). */
  tools(owner: OwnerId, refresh?: boolean): Promise<CodingTool[]>
  /** The models Agentry's own loop offers. */
  models(): Promise<Array<{ id: string; label: string; available: boolean; reason?: string }>>
  /** The agents that run outside Agentry. */
  outside?(): Promise<OutsideAgent[]>
  /** Starts the check (default: really start the program); tests pass a fake spawn. */
  check?(input: AcpCheckInput): Promise<AcpCheckResult>
  /** DSH's write-fence sandbox, if the host has one: the Check runs the agent under it, and says so when it is absent instead of running unconfined. */
  confine?(): AcpConfiner | undefined
  /** Environment and platform the check starts the program with (tests). */
  checkOptions?: Partial<AcpCheckInput>
}

export class HarnessApi {
  constructor(private readonly deps: HarnessDeps) {}

  /** Models found for preset ACP tools, kept for the process (only a successful look is kept). */
  readonly #presetModels = new Map<string, { models: HarnessModel[]; models_state: ModelsState }>()
  readonly #presetLooking = new Map<string, Promise<AcpCheckResult>>()

  routes(): Route[] {
    return [
      { method: 'GET', pattern: '/agents/harnesses', handler: (_req, res, url, _params, p) => this.harnesses(res, p.owner, url.searchParams.get('refresh') === '1') },
      { method: 'GET', pattern: '/agents/coding-agents', handler: (_req, res, _url, _params, p) => this.list(res, p.owner) },
      { method: 'POST', pattern: '/agents/coding-tools/:tool/models', handler: (_req, res, url, params, p) => this.presetModels(res, routeParam(params, 'tool'), url.searchParams.get('refresh') === '1', p.owner) },
      { method: 'POST', pattern: '/agents/coding-agents/check', handler: (req, res, _url, _params, p) => this.checkDraft(req, res, p.owner) },
      { method: 'POST', pattern: '/agents/coding-agents', handler: (req, res, _url, _params, p) => this.create(req, res, p.owner) },
      { method: 'POST', pattern: '/agents/coding-agents/:agent_id/check', handler: (_req, res, _url, params, p) => this.checkSaved(res, routeParam(params, 'agent_id'), p.owner) },
      { method: 'POST', pattern: '/agents/coding-agents/:agent_id', handler: (req, res, _url, params, p) => this.update(req, res, routeParam(params, 'agent_id'), p.owner) },
      { method: 'DELETE', pattern: '/agents/coding-agents/:agent_id', handler: (_req, res, _url, params, p) => this.remove(res, routeParam(params, 'agent_id'), p.owner) },
    ]
  }

  /** `refresh` looks again for the programs on this computer (one was just installed or signed in). */
  async harnesses(res: ServerResponse, owner: OwnerId, refresh = false): Promise<void> {
    const [models, tools, agents, outside] = await Promise.all([this.deps.models().catch(() => []), this.deps.tools(owner, refresh), this.deps.customAgents.list(owner), this.deps.outside?.() ?? []])
    const custom: CustomHarness[] = agents.map(agent => ({
      id: agent.id,
      name: agent.name,
      models: agent.check?.models,
      models_state: agent.check?.models_state,
      found: agent.check === null ? undefined : !(agent.check.error ?? '').includes('was not found'),
    }))
    json(res, 200, { object: 'list', data: buildHarnesses(models, tools, custom, this.#presetModels, outside) })
  }

  async presetModels(res: ServerResponse, toolId: string, refresh: boolean, owner: OwnerId): Promise<void> {
    const agent = acpAgent(toolId)
    if (agent === undefined) { notFound(res, `Tool "${toolId}" not found`); return }
    const cached = this.#presetModels.get(toolId)
    if (cached !== undefined && !refresh) { json(res, 200, { ok: true, ...cached }); return }
    const tool = (await this.deps.tools(owner)).find(entry => entry.id === toolId)
    if (tool === undefined) { notFound(res, `Tool "${toolId}" not found`); return }
    if (tool.installed !== true) { json(res, 200, { ok: false, models: [], models_state: 'failed', error: `${agent.name} is not installed on this computer.` }); return }
    let looking = this.#presetLooking.get(toolId)
    if (looking === undefined) {
      looking = this.#run(agent.command, [...agent.args], {})
      this.#presetLooking.set(toolId, looking)
      void looking.then(() => undefined, () => undefined).finally(() => { this.#presetLooking.delete(toolId) })
    }
    const result = await looking
    const models = result.models ?? []
    if (result.ok) this.#presetModels.set(toolId, { models, models_state: result.models_state ?? 'confirmed' })
    json(res, 200, { ...result, models, models_state: result.models_state ?? (result.ok ? 'confirmed' : 'failed') })
  }

  async list(res: ServerResponse, owner: OwnerId): Promise<void> {
    json(res, 200, { object: 'list', data: await this.deps.customAgents.list(owner), secrets_enabled: this.deps.customAgents.enabled })
  }

  #off(res: ServerResponse): boolean {
    if (this.deps.customAgents.enabled) return false
    json(res, 501, { error: { type: 'server_error', message: 'This server cannot store agents. Ask the administrator to set AGENTRY_SECRETS_KEY.', code: 'secrets_disabled' } })
    return true
  }

  async create(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    const body = await readBody(req)
    const checked = validateCustomAgent(body, false)
    if (!checked.ok) { badRequest(res, checked.message); return }
    if (this.#off(res)) return
    try {
      const agent = await this.deps.customAgents.create(owner, checked.input)
      json(res, 200, agent)
    } catch (error: unknown) {
      if (error instanceof TooManyAgents) { json(res, 409, { error: { type: 'invalid_request_error', message: error.message, code: 'too_many_agents' } }); return }
      if (error instanceof SecretsDisabledError) { this.#off(res); return }
      throw error
    }
  }

  async update(req: IncomingMessage, res: ServerResponse, id: string, owner: OwnerId): Promise<void> {
    const body = await readBody(req)
    const checked = validateCustomAgent(body, true)
    if (!checked.ok) { badRequest(res, checked.message); return }
    if (this.#off(res)) return
    const change = {
      ...(body['name'] === undefined ? {} : { name: checked.input.name }),
      ...(body['command'] === undefined ? {} : { command: checked.input.command }),
      ...(body['args'] === undefined ? {} : { args: checked.input.args }),
      ...(body['env'] === undefined ? {} : { env: checked.input.env }),
    }
    const agent = await this.deps.customAgents.update(owner, id, change)
    if (agent === undefined) { notFound(res, `Agent "${id}" not found`); return }
    json(res, 200, agent)
  }

  async remove(res: ServerResponse, id: string, owner: OwnerId): Promise<void> {
    if (this.#off(res)) return
    if (!await this.deps.customAgents.remove(owner, id)) { notFound(res, `Agent "${id}" not found`); return }
    json(res, 200, { id, deleted: true })
  }

  async #run(command: string, args: string[], env: Record<string, string>): Promise<AcpCheckResult> {
    return await (this.deps.check ?? checkAcpCommand)({ command, args, env, confine: this.deps.confine?.(), ...this.deps.checkOptions })
  }

  async checkSaved(res: ServerResponse, id: string, owner: OwnerId): Promise<void> {
    const agent = await this.deps.customAgents.get(owner, id)
    if (agent === undefined) { notFound(res, `Agent "${id}" not found`); return }
    const result = await this.#run(agent.command, agent.args, await this.deps.customAgents.env(owner, id))
    await this.deps.customAgents.recordCheck(owner, id, result)
    json(res, 200, result)
  }

  async checkDraft(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    const body = await readBody(req)
    const checked = validateCustomAgent({ ...body, name: typeof body['name'] === 'string' && body['name'] !== '' ? body['name'] : 'agent' }, false)
    if (!checked.ok) { badRequest(res, checked.message); return }
    const stored = typeof body['id'] === 'string' ? await this.deps.customAgents.env(owner, body['id']) : {}
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(checked.input.env)) {
      const kept = value ?? stored[key]
      if (kept !== undefined) env[key] = kept
    }
    json(res, 200, await this.#run(checked.input.command, checked.input.args, env))
  }
}
