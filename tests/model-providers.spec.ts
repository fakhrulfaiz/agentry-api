/** `/agents/model-providers`: admin-only writes, the key goes to the credential store and never comes back. */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { ownerId, type Role } from '../src/auth/authenticator.ts'
import { ModelProvidersApi, type ModelProviderServices } from '../src/model-providers/routes.ts'
import type { ModelKindCollection } from '../src/store/store.ts'

const servers: Server[] = []
afterEach(() => { for (const s of servers.splice(0)) s.close() })

async function start(roles: Role[]) {
  const providers: Record<string, unknown> = {}
  const keys = new Map<string, string>()
  const services: ModelProviderServices = {
    llm: {
      listConfigurableProviders: () => [{ provider: 'openrouter', displayName: 'openrouter', settingsNs: 'llm-pi-ai', declared: false, defaultBaseURL: 'https://openrouter.ai/api/v1' }],
      listProviders: () => [{ id: 'deepseek-official' }],
      listModels: () => Promise.resolve([]),
      discoverModels: () => Promise.resolve([]),
    },
    settings: {
      describe: () => [{ ns: 'llm-pi-ai', value: { providers } }],
      mutate: (_ns, ops) => {
        // DSH's refusal for a model its catalog lacks, on a provider whose models use several protocols.
        const set = ops.find(op => op.op === 'set')
        if (JSON.stringify(set ?? '').includes('new/model') && !JSON.stringify(ops).includes('openai-completions')) {
          return Promise.reject(new Error('llm-pi-ai: provider "openrouter" model "new/model" needs an api; the installed catalog does not describe it'))
        }
        for (const op of ops) {
          if (op.op === 'unset') delete providers[op.path[1]!]
          else providers[op.path[1]!] = op.value
        }
        return Promise.resolve()
      },
    },
    credentials: {
      describe: ref => Promise.resolve({ configured: keys.has(ref) }),
      set: (ref, value) => { keys.set(ref, value); return Promise.resolve() },
      unset: ref => { keys.delete(ref); return Promise.resolve() },
    },
  }
  // OpenRouter's public model list.
  const live = () => Promise.resolve(Response.json({ data: [{
    id: 'new/model',
    context_length: 5000,
    architecture: { input_modalities: ['text', 'image', 'audio'] },
    reasoning: { supported_efforts: ['max', 'high', 'low', 'none'] },
  }] }))
  const kinds = new Map<string, 'decision' | 'embedding'>()
  const modelKinds: ModelKindCollection = {
    all: () => Promise.resolve(Object.fromEntries(kinds)),
    set: (next) => { for (const [model, kind] of Object.entries(next)) { if (kind === 'chat') kinds.delete(model); else kinds.set(model, kind) } return Promise.resolve() },
    forget: (models) => { for (const model of models) kinds.delete(model); return Promise.resolve() },
  }
  const providersApi = new ModelProvidersApi(() => services, live, () => modelKinds)
  const routes = providersApi.routes()
  const server = createServer((req, res) => {
    const parts = req.url!.split('/').filter(Boolean)
    const route = routes.find(r => r.method === req.method && r.pattern.split('/').filter(Boolean).length === parts.length)!
    void route.handler(req, res, new URL(req.url!, 'http://x'), { provider_id: parts[2]! }, { owner: ownerId('a'), roles: new Set(roles) })
  })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/agents/model-providers`
  const call = (method: string, path = '', body?: unknown) => fetch(`${base}${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) })
  return { call, keys, providers, kinds, providersApi }
}

describe('model providers', () => {
  it('stands another model in for the default only while DeepSeek has no key and another provider works', async () => {
    const { call, keys, providersApi } = await start(['agentry-admin'])
    expect(await providersApi.standIn()).toBeUndefined()
    await call('POST', '/openrouter', { api_key: 'sk', models: ['a/b'] })
    expect(await providersApi.standIn()).toBe('a/b')
    keys.set('DEEPSEEK_API_KEY', 'k')
    expect(await providersApi.standIn()).toBeUndefined()
  })

  it('says whether the server\'s own DeepSeek route has a key', async () => {
    const { call, keys } = await start([])
    expect((await (await call('GET')).json()).default_route).toEqual({ available: false, reason: 'No API key for DeepSeek' })
    keys.set('DEEPSEEK_API_KEY', 'k')
    expect((await (await call('GET')).json()).default_route).toEqual({ available: true })
  })

  it('saves, lists and removes a provider without ever returning its key', async () => {
    const { call, keys } = await start(['agentry-admin'])
    expect((await call('POST', '/openrouter', { api_key: 'sk-secret', models: ['a/b'] })).status).toBe(200)
    const listed = await (await call('GET')).text()
    expect(listed).not.toContain('sk-secret')
    expect(JSON.parse(listed).data[0]).toMatchObject({ id: 'openrouter', has_key: true, models: [{ id: 'a/b', available: true }] })
    expect((await call('DELETE', '/openrouter')).status).toBe(200)
    expect(keys.size).toBe(0)
  })

  it('marks the models of a provider without a key as unavailable, with the reason', async () => {
    const { call, keys } = await start(['agentry-admin'])
    await call('POST', '/openrouter', { api_key: 'sk-secret', models: ['a/b'] })
    keys.clear()
    const row = JSON.parse(await (await call('GET')).text()).data[0]
    expect(row.models).toEqual([{ id: 'a/b', available: false, reason: 'No API key for openrouter' }])
  })

  it('adds a model newer than the built-in catalog by naming the protocol and endpoint', async () => {
    const { call, providers } = await start(['agentry-admin'])
    expect((await call('POST', '/openrouter', { api_key: 'k', models: ['new/model'] })).status).toBe(200)
    const listed = await (await call('GET')).json() as { data: unknown[] }
    expect(listed.data[0]).toMatchObject({ api: 'openai-completions', base_url: 'https://openrouter.ai/api/v1', models: [{ id: 'new/model', available: true }] })
    // Abilities come from the live list; no output limit, which DSH would send with every request.
    expect((providers['openrouter'] as { models: unknown[] }).models).toEqual([
      { id: 'new/model', contextWindow: 5000, input: ['text', 'image'], reasoningEfforts: { off: 'none', low: 'low', high: 'high', max: 'max' } },
    ])
  })

  it('gives an endpoint without a key the header the adapter asks for, and a provider with a key none', async () => {
    const { call, providers } = await start(['agentry-admin'])
    expect((await call('POST', '/ollama', { base_url: 'http://localhost:11434/v1', api: 'openai-completions', models: ['qwen3:8b'] })).status).toBe(200)
    expect(providers['ollama']).toMatchObject({ headers: { authorization: 'Bearer none' } })
    await call('POST', '/other', { base_url: 'http://localhost:9/v1', api: 'openai-completions', models: ['m'], api_key: 'k' })
    expect(providers['other']).not.toHaveProperty('headers')
  })

  it('refuses a non-admin and a name another adapter owns', async () => {
    expect((await (await start(['agentry-user'])).call('POST', '/openrouter', { models: ['m'] })).status).toBe(403)
    expect((await (await start(['agentry-admin'])).call('POST', '/deepseek-official', { models: ['m'] })).status).toBe(409)
  })

  it('keeps the kind of each model, lists the ones that are not chat models, and forgets a removed model', async () => {
    const { call, kinds } = await start(['agentry-admin'])
    expect((await call('POST', '/openrouter', { api_key: 'k', models: ['a/chat', 'typesafe/jev-1.13'], kinds: { 'typesafe/jev-1.13': 'decision' } })).status).toBe(200)
    expect(kinds.get('typesafe/jev-1.13')).toBe('decision')
    const listed = await (await call('GET')).json() as { data: Array<{ model_kinds: Record<string, string> }> }
    expect(listed.data[0]!.model_kinds).toEqual({ 'typesafe/jev-1.13': 'decision' })
    expect((await call('POST', '/openrouter', { models: ['a/chat'] })).status).toBe(200)
    expect(kinds.size).toBe(0)
  })

  it('refuses an unknown kind and a kind for a model that is not being saved', async () => {
    const { call } = await start(['agentry-admin'])
    expect((await call('POST', '/openrouter', { api_key: 'k', models: ['a/b'], kinds: { 'a/b': 'magic' } })).status).toBe(400)
    expect((await call('POST', '/openrouter', { api_key: 'k', models: ['a/b'], kinds: { 'x/y': 'decision' } })).status).toBe(400)
  })
})

describe('model check', () => {
  async function checked(answer: (kind: 'text' | 'image' | 'tool', body: any) => Response) {
    const providers: Record<string, any> = { local: { apiKeyEnv: 'AGENTRY_LLM_LOCAL', baseURL: 'http://llm.test/v1', api: 'openai-completions', models: [{ id: 'm', contextWindow: 9 }] } }
    const seen: string[] = []
    const services = {
      llm: { listConfigurableProviders: () => [], listProviders: () => [], listModels: () => Promise.resolve([]), discoverModels: () => Promise.resolve([]) },
      settings: {
        describe: () => [{ ns: 'llm-pi-ai', value: { providers } }],
        mutate: (_ns: string, ops: any[]) => { for (const op of ops) providers[op.path[1]][op.path[2]] = op.value; return Promise.resolve() },
      },
      credentials: { describe: () => Promise.resolve({ configured: true }), set: () => Promise.resolve(), unset: () => Promise.resolve(), resolve: () => Promise.resolve({ value: 'sk-secret' }) },
    } as unknown as ModelProviderServices
    const fake = ((_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      seen.push(String((init.headers as Record<string, string>)['authorization']))
      const kind = body.tools ? 'tool' : JSON.stringify(body.messages).includes('image_url') ? 'image' : 'text'
      return Promise.resolve(answer(kind, body))
    }) as unknown as typeof fetch
    const api = new ModelProvidersApi(() => services, fake)
    const route = api.routes().find(r => r.pattern.endsWith('/check'))!
    const server = createServer((req, res) => { void route.handler(req, res, new URL(req.url!, 'http://x'), { provider_id: 'local' }, { owner: ownerId('a'), roles: new Set<Role>(['agentry-admin']) }) })
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/x`
    const reply = await fetch(url, { method: 'POST', body: JSON.stringify({ model: 'm' }), headers: { 'content-type': 'application/json' } })
    return { body: await reply.text(), providers, seen }
  }

  const chat = (content: string, tool_calls?: unknown) => Response.json({ choices: [{ message: { content, ...(tool_calls ? { tool_calls } : {}) } }] })

  it('saves image input when the model names the colour, detects tools, and never returns the key', async () => {
    const { body, providers, seen } = await checked(kind => kind === 'image' ? chat('Red.') : kind === 'tool' ? chat('', [{ function: { name: 'get_number' } }]) : chat('OK'))
    expect(JSON.parse(body)).toEqual({ object: 'model_check', model: 'm', text: { ok: true }, images: { ok: true }, tools: { ok: true } })
    expect(providers['local'].models).toEqual([{ id: 'm', contextWindow: 9, input: ['text', 'image'] }])
    expect(body).not.toContain('sk-secret')
    expect(seen[0]).toBe('Bearer sk-secret')
  })

  it('answers no with the endpoint\'s message for an image error and leaves input alone', async () => {
    const { body, providers } = await checked(kind => kind === 'image' ? Response.json({ error: { message: 'image input not supported sk-secret' } }, { status: 400 }) : kind === 'tool' ? chat('no') : chat('OK'))
    const result = JSON.parse(body)
    expect(result.images.ok).toBe(false)
    expect(result.images.reason).toContain('image input not supported')
    expect(body).not.toContain('sk-secret')
    expect(result.tools.ok).toBe(false)
    expect(result.text.ok).toBe(true)
    expect(providers['local'].models[0].input).toBeUndefined()
  })

  it('sets image input on save for the models named in images', async () => {
    const { call, providers } = await start(['agentry-admin'])
    await call('POST', '/custom', { base_url: 'http://x/v1', api: 'openai-completions', models: ['a', 'b'], images: ['b'] })
    expect((providers['custom'] as any).models).toEqual([{ id: 'a' }, { id: 'b', input: ['text', 'image'] }])
  })
})
