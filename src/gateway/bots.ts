/**
 * Owner-scoped HTTP routes for bot profiles.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { BOT_COMPUTER_KINDS, BOT_MASCOT_BODIES, BOT_MASCOT_FACES, BOT_MASCOT_TEXTURES, BotInputError, createBlankBot, deleteBot, evolveAgentToBot, botComputerOf, getBot, isCrownedBot, listBots, updateBotProfile } from '../bot-records.ts'
import { ensureAgentryBot } from '../agentry-bot.ts'
import { listBotComputers, locateComputer } from '../bot-computer.ts'
import type { AgentrySandboxProvider } from '../sandbox/agentry-sandbox-provider.ts'
import { badRequest, errorMessage, json, listQuery, notFound, readBody, routeParam, writeRequestError } from '../http.ts'
import { removeBotFromRooms } from '../room-routing.ts'
import { cleanAlwaysAllow, validateApprovalFields } from '../approvals/levels.ts'
import { AgentInputError, updateSavedAgent } from '../agent-service.ts'
import { validateBrainField, validateHandOverField } from '../coding/hand-over.ts'
import { outsideDefault, toolBrain, type DefaultBrain } from '../coding/settings.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { hasChosen } from '../self-contained.ts'
import { validateToolFields } from '../tool-presets.ts'
import { validateMcpServerIds } from '../mcp-servers.ts'
import type { OAIAgent, ApprovalMode, BotComputer, BotComputerKind, BotPresence, BotProfile, BotUpdate, UpdateAgentParams } from '../types.ts'
import type { GatewayHost } from './host.ts'

/** What decides where a bot runs; written to its agent row. */
type RunsOnFields = Pick<UpdateAgentParams, 'brain' | 'runs_on' | 'model'>

/** @returns the public bot shape, without the internal owner id. */
function botWire(bot: BotProfile, computer: BotComputer, agent?: Pick<OAIAgent, 'preset' | 'tool_groups' | 'mcp_servers' | 'hand_over_coding' | 'brain' | 'runs_on' | 'model'>, standard?: DefaultBrain): Omit<BotProfile, 'owner_id'> {
  const out: Record<string, unknown> = { ...bot }
  delete out.owner_id
  delete out.computer_kind
  delete out.computer_folder
  delete out.computer_service
  out.computer = computer
  out.environment_id = computer.environment_id
  out.department_id = bot.department_id ?? null
  out.record_screen = bot.record_screen ?? true
  out.approval_mode = bot.approval_mode ?? 'ask'
  out.always_allow = bot.always_allow ?? []
  if (isCrownedBot(bot.id)) out.crowned = true
  // The tool settings live on the bot's agent row (a bot is an agent).
  out.preset = agent?.preset ?? null
  out.tool_groups = agent?.tool_groups ?? {}
  out.mcp_servers = agent?.mcp_servers ?? (isCrownedBot(bot.id) ? null : [])
  out.hand_over_coding = agent?.hand_over_coding ?? false
  // What is in effect: the bot's own choice (null: Agentry's loop on purpose), else the owner's default.
  const chosen = agent !== undefined && hasChosen(agent)
  const outside = chosen ? undefined : outsideDefault(standard)
  out.brain = (chosen ? agent.brain : toolBrain(standard)) ?? null
  out.runs_on = (chosen ? agent.runs_on : outside?.runs_on) ?? null
  out.model = outside === undefined ? agent?.model ?? null : outside.model
  return out as Omit<BotProfile, 'owner_id'>
}

/** `@returns` a 400 for invalid bot input, else false. */
function rejectInput(res: ServerResponse, error: unknown): boolean {
  if (!(error instanceof BotInputError)) throw error
  badRequest(res, error.message)
  return true
}

const PRESENCE_VALUES: readonly string[] = ['available', 'working', 'needs_you', 'paused']

/**
 * Body schema for `POST /bots/{id}/update`. Unknown keys are ignored; a wrong
 * type for a known key is a 400 rather than a runtime failure in the service.
 * @param input - parsed JSON body.
 * @returns only the fields the caller supplied.
 */
function parseBotUpdateBody(input: unknown): BotUpdate {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new BotInputError('body must be an object')
  }
  const body = input as Record<string, unknown>
  const patch: BotUpdate = {}
  for (const field of ['name', 'handle', 'icon', 'color'] as const) {
    const value = body[field]
    if (value === undefined) continue
    if (typeof value !== 'string') throw new BotInputError(`${field} must be a string`)
    patch[field] = value
  }
  for (const [field, choices] of [['mascot_body', BOT_MASCOT_BODIES], ['mascot_face', BOT_MASCOT_FACES], ['mascot_texture', BOT_MASCOT_TEXTURES]] as const) {
    const value = body[field]
    if (value === undefined) continue
    if (typeof value !== 'string' || !choices.some((choice) => choice === value)) {
      throw new BotInputError(`${field} must be one of: ${choices.join(', ')}`)
    }
    Object.assign(patch, { [field]: value })
  }
  for (const field of ['greeting', 'social_prompt'] as const) {
    const value = body[field]
    if (value === undefined) continue
    if (value !== null && typeof value !== 'string') throw new BotInputError(`${field} must be a string or null`)
    patch[field] = value
  }
  if (body.presence !== undefined) {
    if (typeof body.presence !== 'string' || !PRESENCE_VALUES.includes(body.presence)) {
      throw new BotInputError('presence must be available, working, needs_you or paused')
    }
    patch.presence = body.presence as BotPresence
  }
  if (body.contact_scope !== undefined) {
    if (body.contact_scope !== null && (!Array.isArray(body.contact_scope) || !body.contact_scope.every(value => typeof value === 'string'))) {
      throw new BotInputError('contact_scope must be null or an array of bot ids')
    }
    patch.contact_scope = body.contact_scope as string[] | null
  }
  if (body.department_id !== undefined) {
    if (body.department_id !== null && typeof body.department_id !== 'string') {
      throw new BotInputError('department_id must be a string or null')
    }
    patch.department_id = body.department_id
  }
  if (body.computer !== undefined) {
    const computer = body.computer as { kind?: unknown; environment_id?: unknown; service_id?: unknown } | null
    if (typeof computer !== 'object' || computer === null || Array.isArray(computer)) throw new BotInputError('computer must be an object')
    if (typeof computer.kind !== 'string' || !BOT_COMPUTER_KINDS.some(kind => kind === computer.kind)) {
      throw new BotInputError(`computer.kind must be one of: ${BOT_COMPUTER_KINDS.join(', ')}`)
    }
    if (computer.environment_id !== undefined && computer.environment_id !== null && typeof computer.environment_id !== 'string') {
      throw new BotInputError('computer.environment_id must be a string or null')
    }
    if (computer.service_id !== undefined && typeof computer.service_id !== 'string') throw new BotInputError('computer.service_id must be a string')
    patch.computer = { kind: computer.kind as BotComputerKind, ...(computer.environment_id !== undefined ? { environment_id: computer.environment_id } : {}), ...(computer.service_id !== undefined ? { service_id: computer.service_id } : {}) }
  }
  if (body.record_screen !== undefined) {
    if (typeof body.record_screen !== 'boolean') throw new BotInputError('record_screen must be true or false')
    patch.record_screen = body.record_screen
  }
  const approvalError = validateApprovalFields(body)
  if (approvalError !== undefined) throw new BotInputError(approvalError)
  if (body.approval_mode !== undefined) patch.approval_mode = body.approval_mode as ApprovalMode
  if (body.always_allow !== undefined) patch.always_allow = cleanAlwaysAllow(body.always_allow as string[])
  if (body.environment_id !== undefined) {
    if (body.environment_id !== null && typeof body.environment_id !== 'string') {
      throw new BotInputError('environment_id must be a string or null')
    }
    patch.environment_id = body.environment_id
  }
  return patch
}

/** Bot profile CRUD. */
export class BotRoutes {
  constructor(
    private readonly host: Pick<GatewayHost, 'computerServices' | 'sandboxServices' | 'thisComputer' | 'store' | 'ctx' | 'sandboxes' | 'toolsConfig' | 'outside'>,
    /** Called when a bot is deleted: its chats stop being followed and its open coding runs stop. */
    private readonly forgetBot: (owner: OwnerId, botId: string) => Promise<void> = () => Promise.resolve(),
    /** The owner's default brain, for a bot with none of its own. */
    private readonly defaultBrain: (owner: OwnerId) => Promise<DefaultBrain | undefined> = () => Promise.resolve(undefined),
  ) {}

  async list(res: ServerResponse, url: URL, owner: OwnerId): Promise<void> {
    listQuery(url)
    await ensureAgentryBot(this.host.store, owner, String(this.host.ctx.agentDefaultModel.currentSelection().model))
    const bots = await listBots(this.host.store, owner)
    bots.sort((a, b) => Number(isCrownedBot(b.id)) - Number(isCrownedBot(a.id)))
    const fallback = await this.defaultBrain(owner)
    json(res, 200, { object: 'list', data: await Promise.all(bots.map(async bot => botWire(bot, await this.#computer(owner, bot), await this.host.store.agents.get(owner, bot.id), fallback))) })
  }

  /** Where the bot works as things are: a computer nobody made or chose yet is on the default location. */
  async #computer(owner: OwnerId, bot: BotProfile): Promise<BotComputer> {
    const computer = botComputerOf(bot)
    if (computer.kind === 'server' || computer.kind === 'sandbox') return computer
    const at = await locateComputer(this.host.store, owner, bot, this.host.computerServices).catch(() => ({ service: undefined }))
    if (at === null) return { kind: 'server', environment_id: null }
    return { ...computer, ...(at.service === undefined ? {} : { service_id: at.service }) }
  }

  /** A choice of computer names its service: the one given, else the bot's, else the one new sandboxes go to. */
  async #nameService(owner: OwnerId, id: string, patch: BotUpdate): Promise<void> {
    const { computer } = patch
    const services = this.host.sandboxServices
    if (computer === undefined || services === undefined || computer.kind === 'server' || computer.kind === 'sandbox') return
    if (computer.service_id === undefined) {
      const bot = await getBot(this.host.store, owner, id)
      const service = (bot === undefined ? undefined : (await this.#computer(owner, bot)).service_id) ?? services.forNew(owner)
      if (service !== undefined) computer.service_id = service
    }
    if (computer.service_id === undefined || !services.usable(computer.service_id, owner)) throw new BotInputError('That sandbox service is not connected')
  }

  /** `GET /agents/bots/computers`: where every bot (and every chat with its own computer) runs, and its state. */
  async computers(res: ServerResponse, owner: OwnerId): Promise<void> {
    const provider = this.host.sandboxes.get('sandbox') as Partial<AgentrySandboxProvider> | undefined
    const data = await listBotComputers(this.host.store, owner, async () => typeof provider?.overview === 'function' ? provider.overview(owner) : undefined, { environmentId: await this.host.thisComputer(owner), services: this.host.computerServices })
    json(res, 200, { object: 'list', now: Math.floor(Date.now() / 1000), data })
  }

  async get(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'bot_id')
    const bot = await getBot(this.host.store, owner, id)
    if (bot === undefined) {
      notFound(res, `Bot "${id}" not found`)
      return
    }
    json(res, 200, botWire(bot, await this.#computer(owner, bot), await this.host.store.agents.get(owner, id), await this.defaultBrain(owner)))
  }

  async create(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    const body = await readBody(req) as unknown as { source_agent_id?: unknown; handle?: unknown; name?: unknown; greeting?: unknown; social_prompt?: unknown; approval_mode?: unknown; always_allow?: unknown; hand_over_coding?: unknown; preset?: unknown; tool_groups?: unknown; mcp_servers?: unknown; brain?: unknown; runs_on?: unknown; model?: unknown }
    const accessError = validateApprovalFields(body) ?? validateHandOverField(body.hand_over_coding) ?? validateBrainField(body.brain) ?? await validateToolFields(this.host.store, owner, this.host.toolsConfig, body) ?? await validateMcpServerIds(this.host.store, owner, body.mcp_servers)
    if (accessError !== undefined) {
      badRequest(res, accessError)
      return
    }
    // Checked before anything is made, so a refused choice leaves no bot behind.
    const source = typeof body.source_agent_id === 'string' ? await this.host.store.agents.get(owner, body.source_agent_id) : undefined
    let runs: RunsOnFields
    try {
      runs = await this.#runs(body, source === undefined ? undefined : { model: source.model, ...(source.runs_on === undefined ? {} : { runs_on: source.runs_on }) })
    } catch (error: unknown) {
      if (!(error instanceof AgentsApiRequestError)) throw error
      writeRequestError(res, error)
      return
    }
    if (body.source_agent_id === undefined || body.source_agent_id === null) {
      try {
        const bot = await createBlankBot(this.host.store, owner, {
          model: String(this.host.ctx.agentDefaultModel.currentSelection().model),
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
        })
        json(res, 200, await this.created(owner, bot, body, runs))
      } catch (error) {
        rejectInput(res, error)
      }
      return
    }
    if (typeof body.source_agent_id !== 'string' || body.source_agent_id === '') {
      badRequest(res, 'Field "source_agent_id" must be an agent id')
      return
    }
    try {
      const bot = await evolveAgentToBot(this.host.store, owner, {
        source_agent_id: body.source_agent_id,
        ...(typeof body.handle === 'string' ? { handle: body.handle } : {}),
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
        ...(typeof body.greeting === 'string' ? { greeting: body.greeting } : {}),
        ...(typeof body.social_prompt === 'string' ? { social_prompt: body.social_prompt } : {}),
      })
      json(res, 200, await this.created(owner, bot, body, runs))
    } catch (error) {
      rejectInput(res, error)
    }
  }

  /**
   * Where the bot runs, from a create or update body. A model named without `runs_on` or `brain` for a bot that has not
   * chosen is a choice for Agentry's own loop: the owner's default would not use it.
   * @throws AgentsApiRequestError 400 for a choice that cannot be.
   */
  async #runs(body: object, existing: Partial<Pick<OAIAgent, 'runs_on' | 'model' | 'brain'>> | undefined): Promise<RunsOnFields> {
    const { brain, runs_on: runsOn, model } = body as RunsOnFields
    if (brain === undefined && runsOn === undefined && model === undefined) return {}
    if (model === '') throw new AgentsApiRequestError('model must not be empty', 400, 'bad_request')
    const fields = await this.host.outside.settle({ ...(brain === undefined ? {} : { brain }), ...(runsOn === undefined ? {} : { runs_on: runsOn }), ...(model === undefined ? {} : { model }) }, existing, () => String(this.host.ctx.agentDefaultModel.currentSelection().model))
    const chosen = fields.runs_on !== undefined || fields.brain !== undefined || (existing !== undefined && hasChosen(existing))
    return chosen ? fields : { ...fields, runs_on: null }
  }

  /** Apply a create body's tool settings to the bot's agent row, then answer with the bot. */
  private async created(owner: OwnerId, bot: BotProfile, body: object, runs: RunsOnFields): Promise<Omit<BotProfile, 'owner_id'>> {
    const done = await this.withAccess(owner, bot, body)
    const { preset, tool_groups: groups, mcp_servers: servers, hand_over_coding: handOver } = body as { preset?: unknown; tool_groups?: unknown; mcp_servers?: unknown; hand_over_coding?: unknown }
    const standard = await this.defaultBrain(owner)
    let agent
    try {
      agent = preset === undefined && groups === undefined && servers === undefined && handOver === undefined && Object.keys(runs).length === 0
        ? await this.host.store.agents.get(owner, bot.id)
        : await updateSavedAgent(this.host.store, owner, bot.id, { ...runs, ...(preset === undefined ? {} : { preset: preset as string | null }), ...(groups === undefined ? {} : { tool_groups: groups as never }), ...(servers === undefined ? {} : { mcp_servers: servers as string[] | null }), ...(handOver === undefined ? {} : { hand_over_coding: handOver as boolean }) })
    } catch (error) {
      if (error instanceof AgentInputError) throw new BotInputError(error.message)
      throw error
    }
    return botWire(done, await this.#computer(owner, done), agent, standard)
  }

  /** Apply `approval_mode` and `always_allow` of a create body (they are validated before anything is made). */
  private async withAccess(owner: OwnerId, bot: BotProfile, body: object): Promise<BotProfile> {
    const { approval_mode: mode, always_allow: list } = body as Record<string, unknown>
    if (mode === undefined && list === undefined) return bot
    const patch = parseBotUpdateBody({ approval_mode: mode, always_allow: list })
    return await updateBotProfile(this.host.store, owner, bot.id, patch) ?? bot
  }

  async update(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'bot_id')
    try {
      const raw = await readBody(req)
      const patch = parseBotUpdateBody(raw)
      await this.#nameService(owner, id, patch)
      const toolError = validateHandOverField(raw['hand_over_coding']) ?? validateBrainField(raw['brain']) ?? await validateToolFields(this.host.store, owner, this.host.toolsConfig, raw) ?? await validateMcpServerIds(this.host.store, owner, raw['mcp_servers'])
      if (toolError !== undefined) throw new BotInputError(toolError)
      const runs = await this.#runs(raw, await this.host.store.agents.get(owner, id))
      const bot = await updateBotProfile(this.host.store, owner, id, patch)
      if (bot === undefined) {
        notFound(res, `Bot "${id}" not found`)
        return
      }
      json(res, 200, await this.created(owner, bot, { preset: raw['preset'], tool_groups: raw['tool_groups'], mcp_servers: raw['mcp_servers'], hand_over_coding: raw['hand_over_coding'] }, runs))
    } catch (error) {
      if (error instanceof AgentsApiRequestError) {
        writeRequestError(res, error)
        return
      }
      rejectInput(res, error)
    }
  }

  async delete(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'bot_id')
    if (await getBot(this.host.store, owner, id) === undefined) {
      notFound(res, `Bot "${id}" not found`)
      return
    }
    if (isCrownedBot(id)) { badRequest(res, 'Agentry cannot be deleted'); return }
    await removeBotFromRooms(this.host.store, owner, id)
    await this.forgetBot(owner, id).catch((error: unknown) => { this.host.ctx.logger.warn(`agents-api: could not stop the work of deleted bot ${id}: ${errorMessage(error)}`) })
    if (!await deleteBot(this.host.store, owner, id)) {
      notFound(res, `Bot "${id}" not found`)
      return
    }
    json(res, 200, { id, object: 'bot.deleted', deleted: true })
  }
}
