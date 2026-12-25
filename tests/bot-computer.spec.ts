/**
 * Bot computers: the kind of an older bot, `own` and `desktop` made once and kept, a chat's override, the
 * computers list and where its route sits.
 */

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { BotComputers, DESKTOP_TEMPLATE_ID, listBotComputers, resolveComputerNote, type ComputerOverview, type ComputerServices } from '../src/bot-computer.ts'
import { botComputerOf, createBlankBot, updateBotProfile } from '../src/bot-records.ts'
import { BUILTIN_TEMPLATES } from '../src/environment/builtin-templates.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { matchRoute } from '../src/http.ts'
import { browserMcpTool } from '../src/mount-browser.ts'
import { desktopMcpTool } from '../src/mount-desktop.ts'
import { bridgeConfigFromEnv } from '../src/sandbox/remote/stdio-bridge.ts'
import { createRoom, setRoomComputer } from '../src/room-routing.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import type { BotProfile } from '../src/types.ts'
import { openAuthenticator } from './open-auth.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'
import { botsEnabled } from './support/features.ts'

const alice = ownerId('alice')

/** No sandbox service, and services by id. */
const nowhere: ComputerServices = { defaultFor: () => null, serviceOf: () => undefined, get: () => undefined, notConnected: () => new Error('not connected') }
const connected = (ids: Record<string, string | null>, defaultId: string | null): ComputerServices => ({ ...nowhere, defaultFor: () => defaultId, get: id => ids[id] ?? undefined, notConnected: id => new Error(`${id ?? 'It'} is not connected`) })

async function setup(options: { services?: ComputerServices; thisComputer?: () => Promise<string> } = {}) {
  const store = new MemoryStore()
  await store.ensureOwner(alice)
  const made: Array<{ body: Record<string, unknown>; metadata: Record<string, string> }> = []
  const computers = new BotComputers({
    store,
    ...options,
    provision: async (owner, body, metadata) => {
      made.push({ body, metadata })
      const id = `env_${String(made.length)}`
      await store.environments.create(owner, {
        id, object: 'environment', // As the gateway does: a request that names no provider gets the deployment's default, plain folders here.
        provider: typeof body['provider'] === 'string' ? body['provider'] : 'local', status: 'connected', created_at: 1,
        provider_metadata: { sandbox_id: `sbx_${String(made.length)}`, workspace_directory: '/workspace', name: String(body['name']), ...(typeof body['service_id'] === 'string' ? { service_id: body['service_id'] } : {}), ...metadata },
      })
      return { id }
    },
  })
  // A bot made before shared computers: it keeps its own computer.
  const created = await createBlankBot(store, alice, { model: 'deepseek-chat', name: 'Wren' })
  const bot = await store.bots.update(alice, created.id, { ...created, computer_kind: 'own' }) as BotProfile
  return { store, made, computers, bot, created }
}

async function sandboxEnv(store: MemoryStore, id: string): Promise<void> {
  await store.environments.create(alice, { id, object: 'environment', provider: 'sandbox', status: 'connected', created_at: 1, provider_metadata: { sandbox_id: `sbx_${id}`, workspace_directory: '/workspace' } })
}

describe('a computer is always a sandbox', () => {
  it('two shared bots starting together, and a chat set to shared, use one sandbox', async () => {
    const { store, made, computers, bot, created } = await setup()
    const other = await createBlankBot(store, alice, { model: 'deepseek-chat', name: 'Ember' })
    await store.bots.update(alice, created.id, { ...bot, computer_kind: 'shared' })
    const [a, b] = await Promise.all([computers.environmentFor(alice, created.id), computers.environmentFor(alice, other.id)])
    expect(a).toBe(b)
    expect(made).toHaveLength(1)
    expect((await store.environments.get(alice, a!))?.provider).toBe('sandbox')
    // Next turn, and a chat of an `own` bot set to the shared computer: still the same one.
    expect(await computers.environmentFor(alice, created.id)).toBe(a)
    await store.bots.update(alice, created.id, { ...bot, computer_kind: 'own', environment_id: null })
    const room = await createRoom(store, alice, { member_bot_ids: [created.id] })
    await setRoomComputer(store, alice, room.id, { kind: 'shared' })
    expect(await computers.environmentFor(alice, created.id, room.id)).toBe(a)
    expect(made).toHaveLength(1)
  })

  it('an own computer is a sandbox, made once', async () => {
    const { made, computers, bot } = await setup()
    const first = await computers.environmentFor(alice, bot.id)
    expect(await computers.environmentFor(alice, bot.id)).toBe(first)
    expect(made).toHaveLength(1)
    expect(made[0]!.body['provider']).toBe('sandbox')
  })

  it('without a sandbox service nothing is made and the bot works on the server', async () => {
    const { made, computers, bot } = await setup({ services: nowhere })
    expect(await computers.environmentFor(alice, bot.id)).toBeUndefined()
    expect(made).toHaveLength(0)
  })
})

describe('a bot stays where it started', () => {
  it('works on this computer when a service is connected later, and never falls back to it from a service', async () => {
    const ids: Record<string, string | null> = {}
    let standard: string | null = null
    const services: ComputerServices = { ...connected(ids, null), defaultFor: () => standard }
    const { store, made, computers, bot } = await setup({ services, thisComputer: async () => 'env_here' })
    expect(await computers.environmentFor(alice, bot.id)).toBe('env_here')
    // Connected, and even made the default: the bot has worked here, so it stays.
    ids['sbs_a'] = 'A'
    standard = 'sbs_a'
    expect(await computers.environmentFor(alice, bot.id)).toBe('env_here')

    // Moved by its owner, then the service goes away.
    await updateBotProfile(store, alice, bot.id, { computer: { kind: 'shared', service_id: 'sbs_a' } })
    const there = await computers.environmentFor(alice, bot.id)
    expect((await store.environments.get(alice, there!))?.provider_metadata['service_id']).toBe('sbs_a')
    delete ids['sbs_a']
    await expect(computers.environmentFor(alice, bot.id)).rejects.toThrow('sbs_a is not connected')
    // Also when its sandbox was deleted meanwhile.
    await store.environments.delete(alice, there!)
    await expect(computers.environmentFor(alice, bot.id)).rejects.toThrow('sbs_a is not connected')
    expect(made).toHaveLength(1)
  })

  it('shares one computer per service', async () => {
    const { store, made, computers, created } = await setup({ services: connected({ sbs_a: 'A', sbs_b: 'B' }, 'sbs_a') })
    const other = await createBlankBot(store, alice, { model: 'm', name: 'Ember' })
    await updateBotProfile(store, alice, created.id, { computer: { kind: 'shared', service_id: 'sbs_b' } })
    const [b, a] = [await computers.environmentFor(alice, created.id), await computers.environmentFor(alice, other.id)]
    expect(a).not.toBe(b)
    expect(made.map(({ body }) => body['service_id'])).toEqual(['sbs_b', 'sbs_a'])
    // Back to a service where it has one already.
    await updateBotProfile(store, alice, created.id, { computer: { kind: 'shared', service_id: 'sbs_a' } })
    expect(await computers.environmentFor(alice, created.id)).toBe(a)
    expect(made).toHaveLength(2)
  })
})

describe('bot computer kind', () => {
  it('maps bots made before computers, and defaults new bots to shared', async () => {
    const { store, bot, created } = await setup()
    expect(botComputerOf(created)).toEqual({ kind: 'shared', environment_id: null })
    expect(botComputerOf(bot)).toEqual({ kind: 'own', environment_id: null })
    expect(botComputerOf({ environment_id: 'env_a' })).toEqual({ kind: 'sandbox', environment_id: 'env_a' })
    expect(botComputerOf({})).toEqual({ kind: 'server', environment_id: null })
    expect(botComputerOf({ environment_id: null })).toEqual({ kind: 'server', environment_id: null })

    await sandboxEnv(store, 'env_a')
    await expect(updateBotProfile(store, alice, bot.id, { computer: { kind: 'sandbox', environment_id: 'env_missing' } })).rejects.toThrow('sandbox environments')
    await updateBotProfile(store, alice, bot.id, { computer: { kind: 'sandbox', environment_id: 'env_a' } })
    expect(botComputerOf((await store.bots.get(alice, bot.id))!)).toEqual({ kind: 'sandbox', environment_id: 'env_a' })
    // The old field still works: setting it means sandbox, clearing it means server.
    await updateBotProfile(store, alice, bot.id, { environment_id: null })
    expect(botComputerOf((await store.bots.get(alice, bot.id))!)).toEqual({ kind: 'server', environment_id: null })
    await updateBotProfile(store, alice, bot.id, { environment_id: 'env_a' })
    expect((await store.bots.get(alice, bot.id))!.computer_kind).toBe('sandbox')
    // A picked sandbox is never adopted as the bot's own computer.
    await updateBotProfile(store, alice, bot.id, { computer: { kind: 'own' } })
    expect(botComputerOf((await store.bots.get(alice, bot.id))!)).toEqual({ kind: 'own', environment_id: null })
  })
})

describe('own and desktop computers', () => {
  it('creates an own computer once, names it after the bot, and reuses it', async () => {
    const { store, made, computers, bot } = await setup()
    const [first, second] = await Promise.all([computers.environmentFor(alice, bot.id), computers.environmentFor(alice, bot.id)])
    expect(first).toBe('env_1')
    expect(second).toBe('env_1')
    expect(await computers.environmentFor(alice, bot.id)).toBe('env_1')
    expect(made).toEqual([{ body: { provider: 'sandbox', name: "Wren's computer", profile_key: bot.id }, metadata: { bot_id: bot.id, computer: 'own' } }])
    expect(botComputerOf((await store.bots.get(alice, bot.id))!)).toEqual({ kind: 'own', environment_id: 'env_1' })

    // Deleted: a new one is made.
    await store.environments.delete(alice, 'env_1')
    expect(await computers.environmentFor(alice, bot.id)).toBe('env_2')
    expect(made).toHaveLength(2)
  })

  it('makes a desktop computer from the Desktop template, and finds an earlier own one when switching back', async () => {
    const { store, made, computers, bot } = await setup()
    await computers.environmentFor(alice, bot.id)
    await updateBotProfile(store, alice, bot.id, { computer: { kind: 'desktop' } })
    expect(await computers.environmentFor(alice, bot.id)).toBe('env_2')
    expect(made[1]).toEqual({ body: { provider: 'sandbox', name: "Wren's computer", profile_key: bot.id, template_id: DESKTOP_TEMPLATE_ID }, metadata: { bot_id: bot.id, computer: 'desktop' } })
    await updateBotProfile(store, alice, bot.id, { computer: { kind: 'own' } })
    expect(await computers.environmentFor(alice, bot.id)).toBe('env_1')
    expect(made).toHaveLength(2)
  })

  it('has no environment on the server, and uses a picked sandbox as is', async () => {
    const { store, made, computers, bot } = await setup()
    await sandboxEnv(store, 'env_a')
    await updateBotProfile(store, alice, bot.id, { computer: { kind: 'server' } })
    expect(await computers.environmentFor(alice, bot.id)).toBeUndefined()
    await updateBotProfile(store, alice, bot.id, { computer: { kind: 'sandbox', environment_id: 'env_a' } })
    expect(await computers.environmentFor(alice, bot.id)).toBe('env_a')
    expect(made).toHaveLength(0)
  })

  it('lets a chat override win over the bot, and null go back to the bot', async () => {
    const { store, made, computers, bot } = await setup()
    await sandboxEnv(store, 'env_b')
    const room = await createRoom(store, alice, { member_bot_ids: [bot.id] })
    await setRoomComputer(store, alice, room.id, { kind: 'sandbox', environment_id: 'env_b' })
    expect(await computers.environmentFor(alice, bot.id, room.id)).toBe('env_b')
    expect(made).toHaveLength(0)
    await setRoomComputer(store, alice, room.id, { kind: 'server' })
    expect(await computers.environmentFor(alice, bot.id, room.id)).toBeUndefined()
    await setRoomComputer(store, alice, room.id, null)
    expect(await computers.environmentFor(alice, bot.id, room.id)).toBe('env_1')
    await expect(setRoomComputer(store, alice, room.id, { kind: 'sandbox', environment_id: 'env_nope' })).rejects.toThrow('sandbox environments')
  })
})

describe('the shared computer', () => {
  /** Another bot, as the app makes it now (shared by default). */
  const another = async (store: MemoryStore, name: string, handle?: string) => {
    const bot = await createBlankBot(store, alice, { model: 'deepseek-chat', name })
    return handle === undefined ? bot : (await updateBotProfile(store, alice, bot.id, { handle }))!
  }

  it('is one environment for all shared bots, even when two need it at the same moment', async () => {
    const { store, made, computers } = await setup()
    const created = await another(store, 'Sol')
    const second = await another(store, 'Ember')
    const ids = await Promise.all([computers.environmentFor(alice, created.id), computers.environmentFor(alice, second.id), computers.environmentFor(alice, created.id)])
    expect(new Set(ids).size).toBe(1)
    expect(made).toEqual([{ body: { provider: 'sandbox', name: "Bots' computer", profile_key: 'bots-shared' }, metadata: { shared_bots: '1', computer: 'shared' } }])
    expect(botComputerOf((await store.bots.get(alice, created.id))!)).toEqual({ kind: 'shared', environment_id: ids[0] })
    expect(botComputerOf((await store.bots.get(alice, second.id))!)).toEqual({ kind: 'shared', environment_id: ids[0] })
  })

  it('is found by its marker, not its name, and is made again when deleted', async () => {
    const { store, made, computers } = await setup()
    const created = await another(store, 'Sol')
    // A look-alike by name is not it.
    await store.environments.create(alice, { id: 'env_named', object: 'environment', provider: 'sandbox', status: 'connected', created_at: 1, provider_metadata: { sandbox_id: 'sbx_n', name: "Bots' computer" } })
    const first = await computers.environmentFor(alice, created.id)
    expect(first).toBe('env_1')
    expect(await computers.environmentFor(alice, created.id)).toBe('env_1')
    await store.environments.delete(alice, 'env_1')
    expect(await computers.environmentFor(alice, created.id)).toBe('env_2')
    expect(made).toHaveLength(2)
  })

  it('gives each bot a folder from its handle that stays when the handle changes, and never the same twice', async () => {
    const { store, computers, created } = await setup()
    const one = await another(store, 'Ember', 'sam')
    const two = await another(store, 'Juniper', 'sam-2')
    const env = (await computers.environmentFor(alice, one.id))!
    expect(await computers.directoryFor(alice, one.id, env)).toBe('bots/sam')
    // Another bot whose handle becomes "sam" later gets a different folder.
    await updateBotProfile(store, alice, one.id, { handle: 'renamed' })
    await updateBotProfile(store, alice, two.id, { handle: 'sam' })
    expect(await computers.directoryFor(alice, one.id, env)).toBe('bots/sam')
    expect(await computers.directoryFor(alice, two.id, env)).toBe('bots/sam-2')
    const folders = await Promise.all([created.id, one.id, two.id].map(id => computers.directoryFor(alice, id, env)))
    expect(new Set(folders).size).toBe(3)
    // Not the shared computer: no folder.
    await sandboxEnv(store, 'env_other')
    expect(await computers.directoryFor(alice, one.id, 'env_other')).toBeUndefined()
  })

  it('is told to a bot in its "Your computer" text, with its own folder', async () => {
    const { store, computers, created } = await setup()
    const bot = await another(store, 'Ember')
    const env = (await computers.environmentFor(alice, bot.id))!
    const note = await resolveComputerNote({ store, overview: async () => undefined, allowedBrowsers: async () => [] }, alice, bot.id, undefined, env)
    expect(note).toContain("Bots' computer")
    expect(note).toContain("shared with the owner's other bots")
    expect(note).toContain('/workspace/bots/ember')
    expect(created.id).not.toBe(bot.id)
  })

  it('leaves older bots as they are, and moves between kinds like own and sandbox', async () => {
    const { store, made, computers, bot } = await setup()
    expect(await computers.environmentFor(alice, bot.id)).toBe('env_1')
    expect(made[0]!.metadata).toEqual({ bot_id: bot.id, computer: 'own' })
    await updateBotProfile(store, alice, bot.id, { computer: { kind: 'shared' } })
    expect(botComputerOf((await store.bots.get(alice, bot.id))!)).toEqual({ kind: 'shared', environment_id: null })
    const shared = await computers.environmentFor(alice, bot.id)
    expect(shared).toBe('env_2')
    await updateBotProfile(store, alice, bot.id, { computer: { kind: 'own' } })
    expect(botComputerOf((await store.bots.get(alice, bot.id))!)).toEqual({ kind: 'own', environment_id: null })
    expect(await computers.environmentFor(alice, bot.id)).toBe('env_1')
    // Deleting a bot leaves the shared computer.
    await store.bots.delete(alice, bot.id)
    expect(await store.environments.get(alice, 'env_2')).toBeDefined()
  })
})

describe('computers list', () => {
  const overview = (state: string, available = true): ComputerOverview => ({
    sandboxes: new Map([['sbx_1', { state, place: 'main', started_at: 100, last_used_at: 90 }]]),
    places: new Map([['main', available]]),
  })

  it('gives each state, one row per bot plus one per differing chat, and asks the service once', async () => {
    const { store, computers, bot } = await setup()
    const other = await createBlankBot(store, alice, { model: 'deepseek-chat', name: 'Ember' })
    await updateBotProfile(store, alice, other.id, { computer: { kind: 'server' } })
    const byBot = async (): Promise<BotProfile['id'][]> => (await listBotComputers(store, alice, async () => undefined)).map(row => row.bot_id)
    // Not created yet.
    let rows = await listBotComputers(store, alice, async () => undefined)
    expect(rows.find(row => row.bot_id === bot.id)).toMatchObject({ kind: 'own', environment_id: null, state: 'none', state_at: null, name: "Wren's computer" })
    expect(rows.find(row => row.bot_id === other.id)).toMatchObject({ kind: 'server', state: 'none', name: 'This server' })
    expect(await byBot()).toHaveLength(2)

    await computers.environmentFor(alice, bot.id)
    let calls = 0
    const read = (value: ComputerOverview | undefined) => async () => { calls += 1; return value }
    rows = await listBotComputers(store, alice, read(overview('running')))
    expect(rows.find(row => row.bot_id === bot.id)).toMatchObject({ environment_id: 'env_1', name: "Wren's computer", place: 'main', state: 'ready', state_at: 100 })
    expect(calls).toBe(1)
    expect((await listBotComputers(store, alice, read(overview('stopped')))).find(row => row.bot_id === bot.id)).toMatchObject({ state: 'asleep', state_at: 90 })
    expect((await listBotComputers(store, alice, read(overview('provisioning')))).find(row => row.bot_id === bot.id)?.state).toBe('starting')
    expect((await listBotComputers(store, alice, read(overview('running', false)))).find(row => row.bot_id === bot.id)?.state).toBe('unreachable')
    expect((await listBotComputers(store, alice, read(undefined))).find(row => row.bot_id === bot.id)?.state).toBe('unreachable')

    const room = await createRoom(store, alice, { member_bot_ids: [bot.id] })
    await setRoomComputer(store, alice, room.id, { kind: 'server' })
    rows = await listBotComputers(store, alice, read(overview('running')))
    expect(rows.filter(row => row.bot_id === bot.id)).toEqual([
      expect.objectContaining({ kind: 'own', state: 'ready' }),
      expect.objectContaining({ kind: 'server', room_id: room.id, state: 'none' }),
    ])
  })

  it.skipIf(!botsEnabled)('is routed before any bot id pattern', () => {
    const gateway = new AgentsGateway({} as unknown as Context, openAuthenticator, '/v1', new MemoryStore(), new SessionRegistry(), testGatewayOptions(createLocalProvider(join(tmpdir(), 'agentry-bot-computers')), new FakeSessionQuery()))
    const first = gateway.routeTable().find(route => route.method === 'GET' && matchRoute(route.pattern, '/agents/bots/computers') !== null)
    expect(first?.pattern).toBe('/agents/bots/computers')
    const bots = gateway.routeTable().filter(route => route.method === 'GET' && matchRoute(route.pattern, '/bots/computers') !== null)
    expect(bots.map(route => route.pattern)).toEqual(['/bots/:bot_id'])
  })
})

describe('desktop template and browser', () => {
  it('lists the Desktop template with its image and internet on', () => {
    expect(BUILTIN_TEMPLATES.find(template => template.id === DESKTOP_TEMPLATE_ID)).toMatchObject({ name: 'Desktop', config: { image: 'ghcr.io/fakhrulfaiz/agentry-sandbox-desktop:1', network: { access: 'enabled' } } })
  })

  it('runs the browser headed on the screen in a desktop sandbox only', () => {
    const base = { owner: 'alice', sandboxId: 'sbx', workspace: '/workspace', sessionId: 's1' }
    const read = (desktop: boolean) => {
      const transport = browserMcpTool({ ...base, desktop }, { url: 'http://x', key: 'k' }).transport as { env: Record<string, string> }
      const values = Object.values(transport.env)
      return { command: values.find(value => value.includes('playwright-mcp')) ?? '', programEnv: values.find(value => value.includes('PLAYWRIGHT_BROWSERS_PATH')) ?? '' }
    }
    expect(read(true).command).not.toContain('--headless')
    // Desktop: attach to the persistent Chromium, never launch one or kill by its DevTools port.
    expect(read(true).command).toContain('--cdp-endpoint')
    expect(read(true).command).toContain('http://127.0.0.1:9222')
    expect(read(true).command).not.toContain('--isolated')
    expect(read(true).command).not.toContain('remote-debugging-port')
    expect(read(false).command).not.toContain('--cdp-endpoint')
    expect(read(true).programEnv).toContain('"DISPLAY":":99"')
    expect(read(false).command).toContain('--headless')
    expect(read(false).programEnv).not.toContain('DISPLAY')
  })
})

describe('desktop MCP server', () => {
  it('starts desktop-mcp on the screen through the bridge', () => {
    const tool = desktopMcpTool({ owner: 'alice', sandboxId: 'sbx', workspace: '/workspace', sessionId: 's1', desktop: true }, { url: 'http://x', key: 'k' })
    expect(tool).toMatchObject({ server_label: 'desktop', required: false })
    const config = bridgeConfigFromEnv((tool.transport as { env: Record<string, string> }).env)
    expect(config).toMatchObject({ cmd: 'node', args: ['/usr/local/lib/agentry/desktop-mcp.mjs'], env: { DISPLAY: ':99' } })
  })
})


describe('Your computer section', () => {
  const overview = async (): Promise<ComputerOverview> => ({
    sandboxes: new Map([['sbx_1', { state: 'running', place: 'workshop-pc', started_at: 1, last_used_at: 1 }]]),
    places: new Map([['workshop-pc', true]]),
  })
  const deps = (store: MemoryStore, allowed: string[]) => ({ store, overview, allowedBrowsers: async () => allowed })

  it('tells a desktop bot its screen, the allowed browser, apps and that files stay', async () => {
    const { store, computers, bot } = await setup()
    await updateBotProfile(store, alice, bot.id, { computer: { kind: 'desktop' } })
    const id = await computers.environmentFor(alice, bot.id)
    const record = (await store.environments.get(alice, id!))!
    await store.environments.update(alice, id!, { ...record, provider_metadata: { ...record.provider_metadata, desktop_browser: 'edge', desktop_firefox: '1' } })
    const text = await resolveComputerNote(deps(store, ['edge', 'firefox']), alice, bot.id, undefined, id!)
    expect(text).toBe("Your computer: Wren's computer (a desktop with a screen, on workshop-pc). It is yours across all your chats: files in /workspace, software you installed and browser sign-ins stay between chats, so check what is there before reinstalling or recreating. This chat already runs on it; you don't need sandbox_create or sandbox_exec for it. Browser: Microsoft Edge (shown on the screen). Apps: terminal, files, editor, Firefox.")
    // The admin no longer allows Edge or Firefox, or cannot be reached: Chromium, no Firefox.
    expect(await resolveComputerNote(deps(store, []), alice, bot.id, undefined, id!)).toContain('Browser: Chromium (shown on the screen). Apps: terminal, files, editor.')
  })

  it('says a Linux sandbox for an own computer and nothing for a desktop line', async () => {
    const { store, computers, bot } = await setup()
    const id = await computers.environmentFor(alice, bot.id)
    const text = await resolveComputerNote(deps(store, ['chrome']), alice, bot.id, undefined, id!)
    expect(text).toContain('(a Linux sandbox, on workshop-pc)')
    expect(text).not.toContain('Browser:')
  })

  it('shows nothing when the chat is not on the bot\'s computer', async () => {
    const { store, computers, bot } = await setup()
    await computers.environmentFor(alice, bot.id)
    await sandboxEnv(store, 'env_other')
    expect(await resolveComputerNote(deps(store, []), alice, bot.id, undefined, 'env_other')).toBeUndefined()
    expect(await resolveComputerNote(deps(store, []), alice, 'bot_missing', undefined, 'env_other')).toBeUndefined()
  })
})
