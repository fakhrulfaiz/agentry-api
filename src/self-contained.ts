/**
 * Self-contained model providers. Each "model" of such a provider is a whole agent that runs outside Agentry: Agentry's
 * instructions, tools, apps, skills and memory do not reach it. Clients choose one with `runs_on` (`<provider>/<id>`), so
 * `model` stays free for the agent's own model. Inside DSH the pair is one model id, `<provider>/<id>` or
 * `<provider>/<id>@<model>`. The provider ids come from the plugin's config (`selfContainedProviders`, default none).
 */
import { brainRoute } from './coding/chat-brain.ts'
import { AgentsApiRequestError } from './errors.ts'
import { describerName, readInside, visible, type OutsideDescriber, type OutsideInside } from './outside-inside.ts'
import type { OAIAgent } from './types.ts'

/** Longer than an agent takes to load; the first look at one may first install its packages, and goes on after this. */
const INSIDE_MS = 45_000

/** What an agent record says about where it runs. */
export interface RunsOnChoice {
  runs_on?: string | null | undefined
  model?: string | null | undefined
  brain?: unknown
}

/** The owner's default when it is an outside agent; a null model is the agent's own default. */
export interface OutsideDefault {
  runs_on: string
  model: string | null
}

/** One outside agent, as pickers need it. */
export interface OutsideAgent {
  /** The `runs_on` value. */
  id: string
  name: string
  description: string
  /** The agent's own models; empty when it offers no choice. */
  models: string[]
  /** What it is written with, such as `langgraph`, and its model when none is chosen; when its plugin says so. */
  framework?: string
  model?: string
  available: boolean
  /** Why it cannot answer now, in words for a person. */
  reason?: string
}

/** The part of DSH's `llm` service used here. */
interface ModelCatalog {
  listProviders(): ReadonlyArray<{ id: string }>
  listModels(provider: string): Promise<ReadonlyArray<{ id: string; name?: unknown; description?: unknown; badge?: { text: unknown; tone: string } }>>
}

/** Whether an agent record names an outside agent. Enough wherever a saved record or a chat's config is at hand. */
export function runsOutside(agent: RunsOnChoice): agent is RunsOnChoice & { runs_on: string } {
  return typeof agent.runs_on === 'string'
}

/** Whether a record says where it runs at all; `null` is Agentry's own loop on purpose, which counts. */
export function hasChosen(agent: Pick<OAIAgent, 'runs_on' | 'brain'>): boolean {
  return agent.runs_on !== undefined || agent.brain !== undefined
}

const refuse = (message: string, code: string): AgentsApiRequestError => new AgentsApiRequestError(message, 400, code)

/** The model id DSH, the session index and the usage ledger use for an outside agent. */
function routeId(choice: { runs_on: string; model?: string | null | undefined }): string {
  return choice.model == null ? choice.runs_on : `${choice.runs_on}@${choice.model}`
}

export class SelfContained {
  /**
   * @param providers - provider ids whose models are whole agents.
   * @param catalog - DSH's `llm` service, or `undefined` when the host has none.
   * @param service - looks a service up on the DSH context by name.
   */
  constructor(readonly providers: readonly string[], private readonly catalog: () => ModelCatalog | undefined, private readonly service: (name: string) => unknown = () => undefined) {}

  /** What the provider's plugin offers beyond DSH's list, if it does. */
  private describer(provider: string): OutsideDescriber | undefined {
    const found = this.service(describerName(provider)) as OutsideDescriber | undefined
    return typeof found?.describe === 'function' ? found : undefined
  }

  /**
   * What an agent is made of, checked and bounded.
   * @param id - its `runs_on` value.
   * @throws AgentsApiRequestError 404 `resource_not_found` (no such agent), 404 `inside_unsupported` (its provider cannot show
   * agents), 503 `outside_unavailable` (no answer now, with the reason).
   */
  async inside(id: string, refresh = false): Promise<OutsideInside> {
    const provider = this.providerOf(id)
    const gone = (): AgentsApiRequestError => new AgentsApiRequestError(`There is no agent "${id}".`, 404, 'resource_not_found')
    if (provider === undefined || this.catalog()?.listProviders().some(row => row.id === provider) !== true) throw gone()
    const describer = this.describer(provider)
    if (describer === undefined) throw new AgentsApiRequestError('This server cannot show what is inside this agent. Update the plugin that connects it.', 404, 'inside_unsupported')
    const unavailable = (message: string): AgentsApiRequestError => new AgentsApiRequestError(message, 503, 'outside_unavailable')
    const signal = AbortSignal.timeout(INSIDE_MS)
    let late: (() => void) | undefined
    const answer = await Promise.race([
      // Only an `error` the plugin wrote for people is passed on; what it throws may name an address.
      Promise.resolve().then(() => describer.describe(id.slice(provider.length + 1), { signal, refresh })).catch(() => ({ error: '' })),
      new Promise<{ error: string; gone?: boolean }>((resolve) => {
        late = () => { setTimeout(() => { resolve({ error: 'This agent did not answer in time. Try again in a moment.' }) }, 500).unref() }
        signal.addEventListener('abort', late, { once: true })
      }),
    ]).finally(() => { if (late !== undefined) signal.removeEventListener('abort', late) })
    const { gone: isGone, error, view, page } = (answer ?? {}) as { gone?: unknown; error?: unknown; view?: unknown; page?: unknown }
    if (isGone === true) throw gone()
    const inside = error === undefined ? readInside(view, page) : undefined
    if (inside === undefined) throw unavailable(typeof error === 'string' && error !== '' ? error.slice(0, 500) : 'This agent could not be read.')
    return inside
  }

  /** The self-contained provider a `runs_on` value or model id belongs to, whether or not it is mounted. */
  providerOf(id: string | null | undefined): string | undefined {
    if (typeof id !== 'string') return undefined
    const provider = id.slice(0, Math.max(0, id.indexOf('/')))
    return this.providers.includes(provider) ? provider : undefined
  }

  /** `dock/x@m` given as a model is read as the pair it stands for; anything else is returned as it is. */
  split<T extends RunsOnChoice>(choice: T): T {
    if (choice.runs_on != null || this.providerOf(choice.model) === undefined) return choice
    const [runsOn, ...model] = choice.model!.split('@')
    return { ...choice, runs_on: runsOn, model: model.length === 0 ? null : model.join('@') }
  }

  /**
   * The route of an agent that runs outside or of a chat whose brain answers in it, or `undefined` for one on Agentry's own loop. It never names another
   * provider: with the provider gone, the call fails there and no other model answers.
   */
  route(agent: RunsOnChoice): { provider: string; model: string } | undefined {
    const brain = brainRoute(agent as Pick<OAIAgent, 'brain'>)
    if (brain !== undefined) return brain
    const choice = this.split(agent)
    if (!runsOutside(choice)) return undefined
    return { provider: this.providerOf(choice.runs_on) ?? choice.runs_on.split('/')[0]!, model: routeId(choice) }
  }

  /** The model id an agent record stands for: the route of one that runs outside, else its own model. */
  modelId(agent: RunsOnChoice): string {
    return this.route(agent)?.model ?? agent.model ?? ''
  }

  /** Every outside agent the mounted providers list. A provider that is not mounted or cannot list adds nothing. */
  async list(): Promise<OutsideAgent[]> {
    const catalog = this.providers.length === 0 ? undefined : this.catalog()
    if (catalog === undefined) return []
    const mounted = new Set(catalog.listProviders().map(provider => provider.id))
    const agents = new Map<string, OutsideAgent>()
    for (const provider of this.providers.filter(id => mounted.has(id))) {
      const [rows, more] = await Promise.all([
        catalog.listModels(provider).catch(() => []),
        Promise.resolve().then(() => this.describer(provider)?.list?.()).catch(() => undefined),
      ])
      const extra = new Map((Array.isArray(more) ? more : []).map(row => [`${provider}/${String(row?.id)}`, row]))
      for (const row of rows) {
        const [id, ...own] = row.id.split('@') as [string, ...string[]]
        const agent = agents.get(id) ?? { id, name: id.slice(id.indexOf('/') + 1), description: '', models: [], available: true }
        agents.set(id, agent)
        if (own.length > 0) {
          agent.models.push(own.join('@'))
          continue
        }
        if (typeof row.name === 'string' && row.name !== '') agent.name = visible(row.name)
        if (typeof row.description === 'string') agent.description = visible(row.description)
        const { framework, model } = extra.get(id) ?? {}
        if (typeof framework === 'string' && /^[\w.-]{1,64}$/u.test(framework)) agent.framework = framework
        if (typeof model === 'string' && model !== '') agent.model = model.slice(0, 200)
        // DSH's list has no field for "cannot answer now": a warning badge says why.
        if (row.badge?.tone === 'warning') {
          agent.available = false
          if (typeof row.badge.text === 'string') agent.reason = row.badge.text
        }
      }
    }
    return [...agents.values()]
  }

  /**
   * Check a choice against the lists. An agent that is listed but cannot answer now passes: its message says why.
   * @param isDefault - the choice is the owner's default, which the message then names as the thing to change.
   * @throws AgentsApiRequestError 400 `runs_on_not_found` or `runs_on_model_not_found`.
   */
  async check(choice: { runs_on: string; model?: string | null | undefined }, isDefault = false): Promise<OutsideAgent> {
    const agent = (await this.list()).find(row => row.id === choice.runs_on)
    if (agent === undefined) {
      throw refuse(isDefault
        ? `The default agent "${choice.runs_on}" is not available. Choose another agent for this chat, or change the default.`
        : `There is no agent "${choice.runs_on}" to run on.`, 'runs_on_not_found')
    }
    if (choice.model != null && !agent.models.includes(choice.model)) {
      throw refuse(`${agent.name} does not offer the model "${choice.model}". ${agent.models.length === 0 ? 'It has no models to choose from.' : `Choose one of: ${agent.models.join(', ')}.`}`, 'runs_on_model_not_found')
    }
    return agent
  }

  /**
   * Settle `runs_on`, `model` and `brain` of a create or update: read the pair, check it, and give `model` the value that
   * fits where the agent now runs.
   * @param params - the request's fields; `runs_on: 'default'` (update) removes the choice.
   * @param existing - the stored agent an update or a chat's own settings go over.
   * @param defaultModel - the model of an agent that comes back to Agentry's own loop without naming one.
   * @returns the fields, ready to be merged.
   * @throws AgentsApiRequestError 400 for a malformed, unknown or conflicting choice.
   */
  async settle<T extends RunsOnChoice & { brain?: unknown }>(params: T, existing: (RunsOnChoice & { brain?: unknown }) | undefined, defaultModel: () => string): Promise<T> {
    const wanted = this.split(params)
    const { runs_on: runsOn, model } = wanted
    if (runsOn !== undefined && runsOn !== null && (typeof runsOn !== 'string' || (runsOn !== 'default' && this.providerOf(runsOn) === undefined))) {
      throw refuse(typeof runsOn === 'string' ? `There is no agent "${runsOn}" to run on.` : 'runs_on must be an agent id or null', 'runs_on_not_found')
    }
    if (model !== undefined && model !== null && typeof model !== 'string') throw refuse('Field "model" must be a string or null', 'bad_request')
    const before = existing === undefined ? undefined : this.split(existing)
    const now = runsOn === undefined ? before?.runs_on : runsOn === 'default' ? undefined : runsOn
    const brain = params.brain === undefined ? existing?.brain : params.brain === 'default' ? undefined : params.brain
    if (typeof now === 'string' && brain != null) {
      throw refuse('An agent runs on one thing: clear "brain" to use "runs_on", or clear "runs_on" to use "brain".', 'runs_on_conflict')
    }
    if (typeof now === 'string') {
      const moved = now !== before?.runs_on
      const own = model !== undefined ? model : moved ? null : before?.model ?? null
      if (moved || model !== undefined) await this.check({ runs_on: now, model: own })
      return { ...wanted, ...(moved || model !== undefined ? { model: own } : {}) }
    }
    // Back on Agentry's own loop: the outside agent's model means nothing there.
    if (typeof before?.runs_on === 'string' && model == null) return { ...wanted, model: defaultModel() }
    if (model === null) throw refuse('Field "model" can be null only together with "runs_on"', 'bad_request')
    return wanted
  }

  /** @throws AgentsApiRequestError 400 `runs_on_not_found` when a chat's outside agent lost its provider, so the chat cannot go on now. */
  requireMounted(agent: RunsOnChoice): void {
    const route = this.route(agent)
    if (route === undefined || this.catalog()?.listProviders().some(provider => provider.id === route.provider) === true) return
    throw refuse(`This chat runs on "${agent.runs_on ?? route.model}", which is not available now. Start a new chat to use something else.`, 'runs_on_not_found')
  }

  /** The refusal for what outside agents cannot do yet; `undefined` for an agent on Agentry's own loop. */
  refusal(agent: RunsOnChoice & { name?: string | null | undefined }, what: 'files' | 'card' | 'workflow'): AgentsApiRequestError | undefined {
    if (this.route(agent) === undefined || brainRoute(agent as Pick<OAIAgent, 'brain'>) !== undefined) return undefined
    const name = agent.name?.trim() || 'This agent'
    if (what === 'files') return refuse(`${name} takes text only: send the message without files or images.`, 'model_takes_no_files')
    return refuse(`${name} runs outside Agentry and cannot ${what === 'card' ? 'take Kanban cards' : 'be a workflow step'} yet.`, 'runs_on_unsupported')
  }
}
