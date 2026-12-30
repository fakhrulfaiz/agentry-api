/**
 * Harnesses and custom ACP agents (Agentry extension, owner scoped).
 *
 * - `GET /agents/harnesses`: `HarnessEntry[]` as `{ object: 'list', data }`: Agentry's own loop (`api`, models from the model providers), every coding tool and every outside agent (`self_contained: true`; its id is the `runs_on` value), with where it runs, its models and whether it is available. Never a credential.
 * - `GET /agents/external/{provider}/{agent_id}/inside` (`?refresh=1`): what an outside agent is made of (graph or crew), checked and bounded (`outside-inside.ts`). The two segments are its `runs_on` value; everyone who may list the agents may look.
 * - `GET /agents/coding-agents`: `{ object: 'list', data: CustomAgent[], secrets_enabled }`, the owner's own ACP agents (never an environment value).
 * - `POST /agents/coding-agents` `{ name, command, args?, env? }`: add one (400 `bad_request`; 409 `too_many_agents`; 501 `secrets_disabled`).
 * - `POST /agents/coding-agents/{id}` `{ name?, command?, args?, env? }`: change one (`env` replaces all variables, a `null` value keeps the stored one).
 * - `DELETE /agents/coding-agents/{id}`.
 * - `POST /agents/coding-agents/{id}/check`: start it on This computer, `initialize`, open one promptless session, answer `{ ok, name?, version?, models?, models_state?, needs_sign_in?, error? }` and keep the answer with the agent.
 * - `POST /agents/coding-tools/{tool}/models` (`?refresh=1`): the models of a tool this server offers, found without a prompt: an ACP tool like a Check (initialize + promptless session, under the write fence), Claude Code and Codex by asking the program (`cli-models.ts`) with the login of this computer or else the owner's stored sign-in. A successful look is kept in memory (per tool and sign-in), a failed one is not. Answers `{ ok, models, models_state, default_model?, needs_sign_in?, error? }` (404 for another tool; one that is not installed or not signed in answers `ok: false`). A successful answer also feeds `models`, `models_state` and `default_model` of `GET /agents/harnesses`.
 * - `GET /agents/coding-tools/{tool}/commands`: the commands of the tool's own program (`brain-commands.ts`), found by the same look; `{ object: 'list', data }`, empty when it tells none or cannot be asked.
 * - `POST /agents/coding-agents/check` `{ command, args?, env?, id? }`: the same for an agent not saved yet (`id` lets a `null` value take the stored one).
 *
 * Custom agents are offered on This computer only. Each is in `GET /agents/coding-tools` for its owner (`source: 'custom'`, `protocol: 'acp'`, id `custom:<id>`) and runs from a chat like Gemini CLI or OpenCode, under the same write fence; the Check runs under it too.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { AgentsApiRequestError } from '../errors.ts'
import type { Route } from '../gateway/types.ts'
import { badRequest, json, notFound, readBody, routeParam, writeRequestError } from '../http.ts'
import { SecretsDisabledError } from '../secrets/owner-secrets.ts'
import type { AcpConfiner } from './acp-confine.ts'
import { checkAcpCommand, type AcpCheckInput, type AcpCheckResult } from './acp-check.ts'
import { acpAgent } from './acp-agents.ts'
import { CustomAgents, TooManyAgents, validateCustomAgent } from './custom-agents.ts'
import { buildHarnesses, type CustomHarness, type FoundModels } from './harness.ts'
import { isCliTool, readCliModels, type CliModelsInput, type CliTool } from './cli-models.ts'
import type { BrainCommand } from './brain-commands.ts'
import type { OutsideInside } from '../outside-inside.ts'
import type { OutsideAgent } from '../self-contained.ts'
import type { CodingTool } from './routes.ts'

/** How long a tool's commands are shown without asking its program again. */
const COMMANDS_MS = 5 * 60_000

const AGENT_REFUSED = 'Only an admin can start a program on this server.'

export interface HarnessDeps {
  customAgents: CustomAgents
  /** The deployment's coding tools for the owner (the `GET /agents/coding-tools` data). */
  tools(owner: OwnerId, refresh?: boolean): Promise<CodingTool[]>
  /** The models Agentry's own loop offers. */
  models(): Promise<Array<{ id: string; label: string; available: boolean; reason?: string }>>
  /** The agents that run outside Agentry. */
  outside?(): Promise<OutsideAgent[]>
  /** What one of them is made of; throws the refusal to answer with. */
  inside?(id: string, refresh: boolean): Promise<OutsideInside>
  /** Whether this owner may start a program of their own on this machine (`host-commands.ts`). */
  mayRunHere(owner: OwnerId): boolean
  /** Starts the check (default: really start the program); tests pass a fake spawn. */
  check?(input: AcpCheckInput): Promise<AcpCheckResult>
  /** DSH's write-fence sandbox, if the host has one: the Check runs the agent under it, and says so when it is absent instead of running unconfined. */
  confine?(): AcpConfiner | undefined
  /** Claude Code's or Codex's program and, unless it runs with the login of this computer (`here`), the owner's stored sign-in. No `path`: not installed. */
  cli?(owner: OwnerId, tool: CliTool, here: boolean): Promise<{ path?: string | undefined; credential?: string | undefined }>
  /** Asks that program (default: really start it); tests pass a fake. */
  cliModels?(input: CliModelsInput): Promise<AcpCheckResult>
  /** Environment and platform the check starts the program with (tests). */
  checkOptions?: Partial<AcpCheckInput>
}

/** Whose list it is: the tool's on this computer, or the one of an owner's stored sign-in as it is now, for the version that is installed. */
function sourceOf(tool: CodingTool, owner: OwnerId): string {
  return isCliTool(tool.id) && tool.signed_in_here !== true ? `${tool.id} ${owner} ${String(tool.updated_at)} ${tool.server_program?.version ?? ''}` : tool.id
}

const CUSTOM = 'custom:'

const modelsIn = (result: AcpCheckResult): FoundModels => ({ models: result.models ?? [], models_state: result.models_state ?? (result.ok ? 'confirmed' : 'failed'), ...(result.default_model === undefined ? {} : { default_model: result.default_model }) })

/** Commands have a route of their own. */
const withoutCommands = ({ commands: _commands, ...rest }: AcpCheckResult): AcpCheckResult => rest

export class HarnessApi {
  constructor(private readonly deps: HarnessDeps) {}

  /** Commands by {@link sourceOf}, with when they were read: the person adds skills to their own program. */
  readonly #commands = new Map<string, { at: number; list: BrainCommand[] }>()
  /** Models found for the tools by {@link sourceOf}, kept for the process (only a successful look is kept). */
  readonly #toolModels = new Map<string, FoundModels>()
  readonly #looking = new Map<string, Promise<AcpCheckResult>>()
  /** The last look of each tool: the next one, for another sign-in, waits for it. */
  readonly #lastLook = new Map<string, Promise<unknown>>()

  routes(): Route[] {
    return [
      { method: 'GET', pattern: '/agents/harnesses', handler: (_req, res, url, _params, p) => this.harnesses(res, p.owner, url.searchParams.get('refresh') === '1') },
      { method: 'GET', pattern: '/agents/external/:provider/:agent_id/inside', handler: (_req, res, url, params) => this.inside(res, `${routeParam(params, 'provider')}/${routeParam(params, 'agent_id')}`, url.searchParams.get('refresh') === '1') },
      { method: 'GET', pattern: '/agents/coding-agents', handler: (_req, res, _url, _params, p) => this.list(res, p.owner) },
      { method: 'POST', pattern: '/agents/coding-tools/:tool/models', handler: (_req, res, url, params, p) => this.toolModels(res, routeParam(params, 'tool'), url.searchParams.get('refresh') === '1', p.owner) },
      { method: 'GET', pattern: '/agents/coding-tools/:tool/commands', handler: (_req, res, _url, params, p) => this.toolCommands(res, routeParam(params, 'tool'), p.owner) },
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
      default_model: agent.check?.default_model,
      found: agent.check === null ? undefined : !(agent.check.error ?? '').includes('was not found'),
    }))
    const found = new Map<string, FoundModels>()
    for (const tool of tools) {
      const source = sourceOf(tool, owner)
      // A new sign-in may be another account, with other models.
      if (refresh && isCliTool(tool.id)) this.#toolModels.delete(source)
      const known = this.#toolModels.get(source)
      if (known !== undefined) found.set(tool.id, known)
    }
    json(res, 200, { object: 'list', data: buildHarnesses(models, tools, custom, found, outside) })
  }

  async inside(res: ServerResponse, id: string, refresh: boolean): Promise<void> {
    if (this.deps.inside === undefined) { notFound(res, `There is no agent "${id}".`); return }
    try {
      json(res, 200, { object: 'agent.external.inside', id, ...await this.deps.inside(id, refresh) })
    } catch (error: unknown) {
      if (!(error instanceof AgentsApiRequestError)) throw error
      writeRequestError(res, error)
    }
  }

  async toolModels(res: ServerResponse, toolId: string, refresh: boolean, owner: OwnerId): Promise<void> {
    const agent = acpAgent(toolId)
    const tool = agent === undefined && !isCliTool(toolId) ? undefined : (await this.deps.tools(owner)).find(entry => entry.id === toolId)
    if (tool === undefined) { notFound(res, `Tool "${toolId}" not found`); return }
    if (tool.sign_in === 'key') { json(res, 200, tool.signed_in
      // It would have to be started in a sandbox to be asked: its own default, set beside the key, is what a chat uses.
      ? { ok: true, models: [], models_state: 'confirmed', ...(tool.model === null ? {} : { default_model: tool.model }) }
      : { ok: false, models: [], models_state: 'signedOut', needs_sign_in: true, error: `${tool.name} has no key.` }); return }
    const source = sourceOf(tool, owner)
    const cached = this.#toolModels.get(source)
    if (cached !== undefined && !refresh) { json(res, 200, { ok: true, ...cached }); return }
    const result = await this.#look(tool, agent, owner, source)
    json(res, 200, { ...withoutCommands(result), ...modelsIn(result) })
  }

  async toolCommands(res: ServerResponse, toolId: string, owner: OwnerId): Promise<void> {
    const answer = (list: readonly BrainCommand[]): void => { json(res, 200, { object: 'list', data: list }) }
    // One the person added is started only by a Check; its commands are known from the last one.
    if (toolId.startsWith(CUSTOM) && await this.deps.customAgents.get(owner, toolId.slice(CUSTOM.length)) !== undefined) { answer(this.#commands.get(toolId)?.list ?? []); return }
    const agent = acpAgent(toolId)
    const tool = agent === undefined && !isCliTool(toolId) ? undefined : (await this.deps.tools(owner)).find(entry => entry.id === toolId)
    if (tool === undefined) { notFound(res, `Tool "${toolId}" not found`); return }
    // One with a key runs in a sandbox only, where it is not asked.
    if (tool.sign_in === 'key') { answer([]); return }
    const source = sourceOf(tool, owner)
    const known = this.#commands.get(source)
    if (known !== undefined) {
      // What is known shows at once; an old list is read again for the next time.
      if (Date.now() - known.at > COMMANDS_MS) void this.#look(tool, agent, owner, source).catch(() => undefined)
      answer(known.list)
      return
    }
    await this.#look(tool, agent, owner, source)
    answer(this.#commands.get(source)?.list ?? [])
  }

  /** Start the program once for its models and commands; looks at the same time share one. */
  async #look(tool: CodingTool, agent: ReturnType<typeof acpAgent>, owner: OwnerId, source: string): Promise<AcpCheckResult> {
    let looking = this.#looking.get(source)
    if (looking === undefined) {
      const before = this.#lastLook.get(tool.id)
      looking = (async () => { await before?.catch(() => undefined); return await (agent === undefined ? this.#askCli(tool, owner) : this.#askAcp(tool, agent)) })()
      this.#looking.set(source, looking)
      this.#lastLook.set(tool.id, looking)
      void looking.then(() => undefined, () => undefined).finally(() => { this.#looking.delete(source) })
    }
    const result = await looking
    if (result.ok) {
      this.#toolModels.set(source, modelsIn(result))
      this.#commands.set(source, { at: Date.now(), list: result.commands ?? [] })
    }
    return result
  }

  async #askAcp(tool: CodingTool, agent: { name: string; command: string; args: readonly string[] }): Promise<AcpCheckResult> {
    if (tool.installed !== true) return { ok: false, error: `${agent.name} is not installed on this computer.` }
    return await this.#run(agent.command, [...agent.args], {})
  }

  /** Claude Code or Codex, with the login a run would use: this computer's, else the stored one (a sandbox gets that). */
  async #askCli(tool: CodingTool, owner: OwnerId): Promise<AcpCheckResult> {
    const here = tool.signed_in_here === true
    if (!here && !tool.signed_in) return { ok: false, models_state: 'signedOut', needs_sign_in: true, error: `${tool.name} is not signed in.` }
    const cli = await this.deps.cli?.(owner, tool.id as CliTool, here)
    if (cli?.path === undefined || (!here && cli.credential === undefined)) return { ok: false, error: `${tool.name} is not installed on this ${here ? 'computer' : 'server'}, so its models cannot be listed.` }
    return await (this.deps.cliModels ?? readCliModels)({ tool: tool.id as CliTool, path: cli.path, credential: here ? undefined : cli.credential })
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
    const result = this.deps.mayRunHere(owner) ? await this.#run(agent.command, agent.args, await this.deps.customAgents.env(owner, id)) : { ok: false, error: AGENT_REFUSED }
    await this.deps.customAgents.recordCheck(owner, id, withoutCommands(result))
    if (result.ok) this.#commands.set(`${CUSTOM}${id}`, { at: Date.now(), list: result.commands ?? [] })
    json(res, 200, withoutCommands(result))
  }

  async checkDraft(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    const body = await readBody(req)
    const checked = validateCustomAgent({ ...body, name: typeof body['name'] === 'string' && body['name'] !== '' ? body['name'] : 'agent' }, false)
    if (!checked.ok) { badRequest(res, checked.message); return }
    if (!this.deps.mayRunHere(owner)) { json(res, 200, { ok: false, error: AGENT_REFUSED }); return }
    const stored = typeof body['id'] === 'string' ? await this.deps.customAgents.env(owner, body['id']) : {}
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(checked.input.env)) {
      const kept = value ?? stored[key]
      if (kept !== undefined) env[key] = kept
    }
    json(res, 200, withoutCommands(await this.#run(checked.input.command, checked.input.args, env)))
  }
}
