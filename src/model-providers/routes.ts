/**
 * Model providers the server can call (Agentry extension), stored where DSH's own Models page stores them:
 * profiles in the `llm-pi-ai` settings section, keys in the harness credential store. Server-wide, not per owner.
 *
 * - `GET /agents/model-providers`: configured providers, and the catalog that can be added. Never a key.
 * - `POST /agents/model-providers/{id}` `{ models, images?, api_key?, base_url?, api?, name? }` (`images`: the model ids that take images, saved as `input: ['text','image']`)`: add or change (admin).
 * - `POST /agents/model-providers/{id}/discover` `{ api_key?, base_url?, api? }`: models it offers (admin).
 * - `POST /agents/model-providers/{id}/check` `{ model }`: tries the saved endpoint with text, an image and a tool call; a model that sees images is saved with `input: ['text','image']` (admin).
 * - `DELETE /agents/model-providers/{id}`: remove, with the key stored here (admin).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Principal } from '../auth/authenticator.ts'
import type { Route } from '../gateway.ts'
import { json, readBody, routeParam } from '../http.ts'
import { checkModel } from './check.ts'
import { OWN_MODELS, type OwnModelRow } from '../computers/models.ts'
import type { ModelKind, ModelKindCollection } from '../store/store.ts'

const NS = 'llm-pi-ai'
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,39}$/
/** Wire protocols a hand-declared endpoint may speak. */
const PROTOCOLS = ['openai-completions', 'openai-responses', 'anthropic-messages']
/** Prefix of the credential references this API creates, the only ones it removes. */
const REF_PREFIX = 'AGENTRY_LLM_'

interface Profile {
  apiKeyEnv?: string
  baseURL?: string
  api?: string
  displayName?: string
  headers?: Record<string, string>
  models?: ModelEntry[]
}

/** One model of a profile; unset fields come from DSH's catalog or its defaults. */
interface ModelEntry {
  id: string
  contextWindow?: number
  input?: string[]
  reasoningEfforts?: Record<string, string>
}

/** The thinking levels DSH offers, in order; a provider calls `off` "none". */
const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** What OpenRouter's public model list says about one model. */
interface LiveModel {
  id: string
  context_length?: number
  architecture?: { input_modalities?: string[] }
  reasoning?: { supported_efforts?: string[] }
}

/**
 * A model's abilities as profile fields. No output limit: DSH would send a named one with every request.
 * Thinking levels only when `high`, the server's default effort, is among them.
 */
function abilities(model: LiveModel): Omit<ModelEntry, 'id'> {
  const input = model.architecture?.input_modalities?.filter(kind => kind === 'text' || kind === 'image') ?? []
  const supported = model.reasoning?.supported_efforts ?? []
  const efforts = EFFORTS.flatMap((level) => {
    const wire = level === 'off' ? 'none' : level
    return supported.includes(wire) ? [[level, wire]] : []
  })
  return {
    ...(model.context_length ? { contextWindow: model.context_length } : {}),
    ...(input.length > 0 ? { input } : {}),
    ...(supported.includes('high') ? { reasoningEfforts: Object.fromEntries(efforts) as Record<string, string> } : {}),
  }
}

/**
 * Abilities of the OpenRouter models DSH's catalog lacks, from the live list. Empty when it cannot be read:
 * the models still save, with DSH's defaults.
 */
async function liveAbilities(get: typeof fetch, baseURL: string, ids: string[]): Promise<Map<string, Omit<ModelEntry, 'id'>>> {
  try {
    const response = await get(`${baseURL.replace(/\/+$/, '')}/models`, { signal: AbortSignal.timeout(10_000) })
    if (!response.ok) return new Map()
    const { data } = await response.json() as { data?: LiveModel[] }
    return new Map((data ?? []).filter(model => ids.includes(model.id)).map(model => [model.id, abilities(model)]))
  } catch {
    return new Map()
  }
}

/** The parts of DSH's `llm`, `settings` and `credentials` services used here. */
export interface ModelProviderServices {
  llm: {
    listConfigurableProviders: () => Array<{ provider: string; displayName: string; settingsNs: string; declared?: boolean; defaultBaseURL?: string; error?: string }>
    listProviders: () => Array<{ id: string }>
    listModels: (provider: string) => Promise<ReadonlyArray<{ id: string }>>
    discoverModels: (ns: string, request: { provider: string; baseURL?: string; api?: string; apiKey?: string }) => Promise<Array<{ id: string; name?: string }>>
  }
  settings: {
    describe: () => Array<{ ns: string; value: unknown }>
    mutate: (ns: string, ops: Array<{ op: 'set'; path: string[]; value: unknown } | { op: 'unset'; path: string[] }>) => Promise<void>
  }
  credentials: {
    describe: (ref: string) => Promise<{ configured: boolean }>
    set: (ref: string, value: string) => Promise<void>
    unset: (ref: string) => Promise<void>
    /** The stored secret; used server-side only, never answered to a client. */
    resolve?: (ref: string) => Promise<{ value: string } | undefined>
  }
}

function fail(res: ServerResponse, status: number, code: string, message: string): void {
  json(res, status, { error: { type: status === 403 ? 'permission_error' : status >= 500 ? 'server_error' : 'invalid_request_error', message, code } })
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)

/** Routes of the server's model providers. */
export class ModelProvidersApi {
  /**
   * @param services - resolves the DSH services, or `undefined` when the profile lacks one.
   * @param get - reads OpenRouter's public model list.
   */
  constructor(
    private readonly services: () => ModelProviderServices | undefined,
    private readonly get: typeof fetch = fetch,
    /** Where model kinds are kept; without it every model is a chat model. */
    private readonly kinds: () => ModelKindCollection | undefined = () => undefined,
    /** Local models on the person's own computers. */
    private readonly own: (owner: string) => OwnModelRow[] = () => [],
    /** A provider is gone: whoever keeps a choice of one of its models lets go of it. */
    private readonly removed: (provider: string) => Promise<void> = () => Promise.resolve(),
  ) {}

  /** Where a provider is and its key, for a server-side call that is not chat (a decision model's own endpoint). Never sent to a client. */
  async connection(provider: string): Promise<{ baseUrl: string; apiKey: string } | undefined> {
    const services = this.services()
    if (services === undefined) return undefined
    const profile = this.profiles(services)[provider]
    const baseUrl = profile?.baseURL ?? services.llm.listConfigurableProviders().find(row => row.settingsNs === NS && row.provider === provider)?.defaultBaseURL
    const ref = profile?.apiKeyEnv
    if (baseUrl === undefined || ref === undefined) return undefined
    const key = await services.credentials.resolve?.(ref)
    return key === undefined ? undefined : { baseUrl, apiKey: key.value }
  }

  routes(): Route[] {
    return [
      { method: 'GET', pattern: '/agents/model-providers', handler: (_req, res, _url, _params, p) => this.list(res, p) },
      { method: 'POST', pattern: '/agents/model-providers/:provider_id/discover', handler: (req, res, _url, params, p) => this.discover(req, res, routeParam(params, 'provider_id'), p) },
      { method: 'POST', pattern: '/agents/model-providers/:provider_id/check', handler: (req, res, _url, params, p) => this.check(req, res, routeParam(params, 'provider_id'), p) },
      { method: 'POST', pattern: '/agents/model-providers/:provider_id', handler: (req, res, _url, params, p) => this.save(req, res, routeParam(params, 'provider_id'), p) },
      { method: 'DELETE', pattern: '/agents/model-providers/:provider_id', handler: (_req, res, _url, params, p) => this.remove(res, routeParam(params, 'provider_id'), p) },
    ]
  }

  private ready(res: ServerResponse): ModelProviderServices | undefined {
    const services = this.services()
    if (services === undefined || !services.settings.describe().some(row => row.ns === NS)) {
      fail(res, 501, 'model_providers_unavailable', 'This server cannot configure model providers.')
      return undefined
    }
    return services
  }

  /** {@link ready}, for an admin and a well-formed id. */
  private writable(res: ServerResponse, id: string, principal: Principal): ModelProviderServices | undefined {
    if (!principal.roles.has('agentry-admin')) {
      fail(res, 403, 'admin_required', 'An Agentry admin role is required to configure model providers.')
      return undefined
    }
    if (!PROVIDER_ID.test(id)) {
      fail(res, 400, 'bad_request', 'A provider id is lowercase letters, digits and hyphens, starting with a letter.')
      return undefined
    }
    return this.ready(res)
  }

  private profiles(services: ModelProviderServices): Record<string, Profile> {
    const value = services.settings.describe().find(row => row.ns === NS)?.value as { providers?: Record<string, Profile> } | undefined
    return value?.providers ?? {}
  }

  /** The models the server's providers offer, each with whether it can be used now and why not; empty when providers cannot be read. */
  async modelOptions(): Promise<Array<{ id: string; label: string; available: boolean; reason?: string }>> {
    const services = this.services()
    if (services === undefined || !services.settings.describe().some(row => row.ns === NS)) return []
    const rows = await this.rows(services)
    return rows.flatMap(row => row.models
      .filter(model => (row.model_kinds as Record<string, string>)[model.id] === undefined || (row.model_kinds as Record<string, string>)[model.id] === 'chat')
      .map(model => ({ id: model.id, label: model.id, available: model.available, ...('reason' in model ? { reason: model.reason } : {}) })))
  }

  /**
   * The chat model to use in place of the server's default when its own route has no key: the first usable one a provider
   * lists. `undefined` when the default works, or when there is no other.
   */
  async standIn(): Promise<string | undefined> {
    const services = this.services()
    if (services === undefined || (await this.defaultRoute(services)).available) return undefined
    return (await this.modelOptions().catch(() => [])).find(model => model.available)?.id
  }

  /** Whether the server's own DeepSeek route can run: a model no provider lists goes there, so a client can tell it would fail. */
  private async defaultRoute(services: ModelProviderServices): Promise<{ available: boolean; reason?: string }> {
    const { configured } = await services.credentials.describe('DEEPSEEK_API_KEY').catch(() => ({ configured: true }))
    return configured ? { available: true } : { available: false, reason: 'No API key for DeepSeek' }
  }

  private async list(res: ServerResponse, principal: Principal): Promise<void> {
    const services = this.ready(res)
    if (services === undefined) return
    const own = this.own(principal.owner)
    const data = [...await this.rows(services), ...(own.length === 0 ? [] : [{
      object: 'model_provider', id: OWN_MODELS, name: 'Your computers', custom: true, has_key: false, base_url: null, api: null, models: own, model_kinds: {}, error: null, managed: true,
    }])]
    const directory = services.llm.listConfigurableProviders().filter(entry => entry.settingsNs === NS)
    json(res, 200, {
      object: 'list',
      data,
      default_route: await this.defaultRoute(services),
      available: directory.filter(entry => entry.declared !== true).map(entry => ({ id: entry.provider, name: entry.displayName })),
      protocols: PROTOCOLS,
      can_configure: principal.roles.has('agentry-admin'),
    })
  }

  private async rows(services: ModelProviderServices) {
    const directory = services.llm.listConfigurableProviders().filter(entry => entry.settingsNs === NS)
    const kinds = await this.kinds()?.all() ?? {}
    const data = await Promise.all(Object.entries(this.profiles(services)).map(async ([id, profile]) => {
      const entry = directory.find(row => row.provider === id)
      // A profile that names no models (added on DSH's page) serves the provider's whole catalog.
      const models = (profile.models?.length ? profile.models : await services.llm.listModels(id).catch(() => [])).map(model => model.id)
      const name = profile.displayName ?? entry?.displayName ?? id
      const custom = entry?.declared === true
      const hasKey = profile.apiKeyEnv !== undefined && (await services.credentials.describe(profile.apiKeyEnv)).configured
      // Why a model cannot be used: the adapter failed, or a built-in provider has no key (a declared endpoint may need none).
      const reason = entry?.error ? `${name} is not working` : !custom && !hasKey ? `No API key for ${name}` : undefined
      return {
        object: 'model_provider',
        id,
        name,
        custom,
        has_key: hasKey,
        base_url: profile.baseURL ?? null,
        api: profile.api ?? null,
        models: models.map((model) => {
          const images = profile.models?.find(row => row.id === model)?.input?.includes('image') === true
          return { id: model, available: reason === undefined, ...(reason === undefined ? {} : { reason }), ...(images ? { images } : {}) }
        }),
        model_kinds: Object.fromEntries(models.flatMap(model => (kinds[model] === undefined ? [] : [[model, kinds[model]]]))),
        error: entry?.error ?? null,
      }
    }))
    return data
  }

  private async discover(req: IncomingMessage, res: ServerResponse, id: string, principal: Principal): Promise<void> {
    const services = this.writable(res, id, principal)
    if (services === undefined) return
    const input = await readBody(req)
    const baseURL = text(input['base_url'])
    const api = text(input['api'])
    const apiKey = text(input['api_key'])
    try {
      const models = await services.llm.discoverModels(NS, {
        provider: id,
        ...(baseURL === undefined ? {} : { baseURL }),
        ...(api === undefined ? {} : { api }),
        ...(apiKey === undefined ? {} : { apiKey }),
      })
      json(res, 200, { object: 'list', data: models.map(model => ({ id: model.id, name: model.name ?? model.id })) })
    } catch (error: unknown) {
      fail(res, 400, 'discovery_failed', message(error))
    }
  }

  private async save(req: IncomingMessage, res: ServerResponse, id: string, principal: Principal): Promise<void> {
    const services = this.writable(res, id, principal)
    if (services === undefined) return
    const input = await readBody(req)
    const ids = Array.isArray(input['models']) ? [...new Set(input['models'].map(text).filter(model => model !== undefined))] : []
    if (ids.length === 0) return fail(res, 400, 'bad_request', 'Field "models" needs at least one model id.')

    const wanted = input['kinds'] ?? {}
    if (typeof wanted !== 'object' || wanted === null || Array.isArray(wanted)) return fail(res, 400, 'bad_request', 'Field "kinds" must map model ids to a kind.')
    const kinds: Record<string, ModelKind> = {}
    for (const [model, kind] of Object.entries(wanted)) {
      if (!ids.includes(model)) return fail(res, 400, 'bad_request', `"${model}" in "kinds" is not one of the models.`)
      if (kind !== 'chat' && kind !== 'decision' && kind !== 'embedding') return fail(res, 400, 'bad_request', 'A kind is chat, decision or embedding.')
      kinds[model] = kind
    }

    const sees = input['images'] ?? []
    if (!Array.isArray(sees)) return fail(res, 400, 'bad_request', 'Field "images" must list model ids.')
    const seesImages = sees.map(text).filter(model => model !== undefined)
    const blind = input['no_images'] ?? []
    if (!Array.isArray(blind)) return fail(res, 400, 'bad_request', 'Field "no_images" must list model ids.')
    const textOnly = blind.map(text).filter(model => model !== undefined)

    const current = this.profiles(services)[id]
    const entry = services.llm.listConfigurableProviders().find(row => row.settingsNs === NS && row.provider === id && row.declared !== true)
    const catalog = entry !== undefined
    if (current === undefined && !catalog && services.llm.listProviders().some(row => row.id === id)) {
      return fail(res, 409, 'provider_exists', `"${id}" is already provided by another part of this server.`)
    }
    const baseURL = text(input['base_url']) ?? current?.baseURL
    const api = text(input['api']) ?? current?.api
    if (api !== undefined && !PROTOCOLS.includes(api)) return fail(res, 400, 'bad_request', `Field "api" must be one of: ${PROTOCOLS.join(', ')}.`)
    if (!catalog && (baseURL === undefined || api === undefined)) return fail(res, 400, 'bad_request', 'A custom provider needs "base_url" and "api".')

    const apiKey = text(input['api_key'])
    // A new key goes under our own reference, so it never overwrites one another provider reads.
    const ref = apiKey === undefined ? current?.apiKeyEnv : `${REF_PREFIX}${id.toUpperCase().replace(/-/g, '_')}`
    const name = text(input['name']) ?? current?.displayName
    let live = new Map<string, Omit<ModelEntry, 'id'>>()
    const gateway = baseURL ?? entry?.defaultBaseURL
    if (id === 'openrouter' && gateway !== undefined) {
      const known = new Set((await services.llm.discoverModels(NS, { provider: id }).catch(() => [])).map(model => model.id))
      const unknown = ids.filter(model => !known.has(model))
      if (unknown.length > 0) live = await liveAbilities(this.get, gateway, unknown)
    }
    // An endpoint without a key (Ollama): the adapter refuses a call that has neither a key nor this header.
    const keyless = !catalog && ref === undefined
    const fields: Profile = {
      ...(keyless ? { headers: { ...current?.headers, authorization: 'Bearer none' } } : {}),
      ...(apiKey === undefined || ref === undefined ? {} : { apiKeyEnv: ref }),
      ...(baseURL === undefined ? {} : { baseURL }),
      ...(api === undefined ? {} : { api }),
      ...(name === undefined ? {} : { displayName: name }),
      models: ids.map((model) => {
        const row: ModelEntry = { ...(current?.models?.find(row => row.id === model) ?? { id: model }), ...live.get(model) }
        if (seesImages.includes(model)) return { ...row, input: ['text', 'image'] }
        if (textOnly.includes(model)) { const { input: _dropped, ...rest } = row; return rest }
        return row
      }),
    }
    // An existing profile is edited field by field, so nothing set elsewhere is rewritten.
    const write = (next: Profile) => services.settings.mutate(NS, current === undefined
      ? [{ op: 'set', path: ['providers', id], value: next }]
      : [
          ...Object.entries(next).map(([key, value]) => ({ op: 'set' as const, path: ['providers', id, key], value })),
          ...(!keyless && current.headers?.['authorization'] === 'Bearer none' ? [{ op: 'unset' as const, path: ['providers', id, 'headers', 'authorization'] }] : []),
        ])
    try {
      if (apiKey !== undefined && ref !== undefined) await services.credentials.set(ref, apiKey)
      await write(fields).catch((error: unknown) => {
        // A model newer than the built-in catalog, on a provider whose models use several protocols (OpenRouter):
        // DSH will not guess. Every such gateway takes chat completions at its default endpoint.
        const fallback = entry?.defaultBaseURL
        if (api !== undefined || fallback === undefined || !message(error).includes('needs an api')) throw error
        return write({ ...fields, api: 'openai-completions', baseURL: baseURL ?? fallback })
      })
    } catch (error: unknown) {
      if (current === undefined && apiKey !== undefined && ref !== undefined) await services.credentials.unset(ref)
      return fail(res, 400, 'provider_rejected', message(error))
    }
    const store = this.kinds()
    if (store !== undefined) {
      const before = (current?.models ?? []).map(model => model.id)
      await store.forget(before.filter(model => !ids.includes(model)))
      await store.set(kinds)
    }
    json(res, 200, { object: 'model_provider', id, models: ids })
  }

  private async check(req: IncomingMessage, res: ServerResponse, id: string, principal: Principal): Promise<void> {
    const services = this.writable(res, id, principal)
    if (services === undefined) return
    const input = await readBody(req)
    const model = text(input['model'])
    if (model === undefined) return fail(res, 400, 'bad_request', 'Field "model" is required.')
    const profile = this.profiles(services)[id]
    if (profile === undefined) return fail(res, 404, 'not_found', `No model provider "${id}".`)
    const baseURL = profile.baseURL ?? services.llm.listConfigurableProviders().find(row => row.settingsNs === NS && row.provider === id)?.defaultBaseURL
    if (baseURL === undefined) return fail(res, 400, 'bad_request', 'This provider has no address to check.')
    const key = profile.apiKeyEnv === undefined ? undefined : (await services.credentials.resolve?.(profile.apiKeyEnv))?.value
    const result = await checkModel(this.get, { api: profile.api ?? 'openai-completions', baseURL, ...(key === undefined ? {} : { apiKey: key }) }, model)
    if (result.images.ok === true) {
      const models = profile.models ?? []
      const next = models.some(row => row.id === model)
        ? models.map(row => (row.id === model ? { ...row, input: ['text', 'image'] } : row))
        : [...models, { id: model, input: ['text', 'image'] }]
      // Only when the provider names its models: a profile without a list serves a catalog that stays as it is.
      if (models.length > 0) await services.settings.mutate(NS, [{ op: 'set', path: ['providers', id, 'models'], value: next }]).catch(() => undefined)
    }
    json(res, 200, { object: 'model_check', model, ...result })
  }

  private async remove(res: ServerResponse, id: string, principal: Principal): Promise<void> {
    const services = this.writable(res, id, principal)
    if (services === undefined) return
    const current = this.profiles(services)[id]
    if (current === undefined) return fail(res, 404, 'not_found', `No model provider "${id}".`)
    try {
      await services.settings.mutate(NS, [{ op: 'unset', path: ['providers', id] }])
    } catch (error: unknown) {
      return fail(res, 400, 'provider_rejected', message(error))
    }
    if (current.apiKeyEnv?.startsWith(REF_PREFIX) === true) await services.credentials.unset(current.apiKeyEnv)
    await this.kinds()?.forget((current.models ?? []).map(model => model.id))
    await this.removed(id)
    json(res, 200, { object: 'model_provider.deleted', id, deleted: true })
  }
}
