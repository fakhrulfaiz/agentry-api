import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { AGENTRY_BOT_ID } from '../src/agent-kind.ts'
import { ensureAgentryBot } from '../src/agentry-bot.ts'
import { BotComputers, SHARED_MARKER, listBotComputers, type ComputerServices } from '../src/bot-computer.ts'
import { createBlankBot } from '../src/bot-records.ts'
import { AgentsApiRequestError } from '../src/errors.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { EnvironmentRoutes } from '../src/gateway/environments.ts'
import { createHostProvider, resolveTier, THIS_COMPUTER_ID, TierUnavailableError } from '../src/local/computer.ts'
import { SandboxRegistry } from '../src/sandbox/registry.ts'
import { MemoryStore } from './support/memory-store.ts'

const alice = ownerId('local')
const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })

async function temp(name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `agentry-${name}-`))
  dirs.push(dir)
  return dir
}

async function setup(options: { host?: boolean; confinement?: { available: boolean; reason?: string } } = {}) {
  const root = await temp('ws')
  const data = await temp('data')
  const home = await temp('home')
  const store = new MemoryStore()
  await store.ensureOwner(alice)
  const sandboxes = new SandboxRegistry('local')
  sandboxes.register(createLocalProvider(root))
  const host = createHostProvider({ dataDir: data, home, defaultFolder: owner => join(root, owner, 'this-computer'), ...(options.confinement === undefined ? {} : { confinement: () => options.confinement! }) })
  if (options.host !== false) sandboxes.register(host)
  const routes = new EnvironmentRoutes({ store, sandboxes, provisioning: new Map(), ctx: { logger: { warn() {} } } } as never)
  return { root, data, home, store, sandboxes, routes, host }
}

const reasonOf = async (work: Promise<unknown>): Promise<unknown> => {
  try { await work } catch (error) { if (error instanceof AgentsApiRequestError) return { status: error.status, code: error.code, ...error.details }; throw error }
  return 'accepted'
}

const nowhere: ComputerServices = { defaultFor: () => null, serviceOf: () => undefined, get: () => undefined, notConnected: () => new Error('not connected') }

describe('This computer environment', () => {
  it('is listed only when the local profile is on', async () => {
    const on = await setup()
    expect(await on.routes.ensureDefaultComputer(alice)).toBe(THIS_COMPUTER_ID)
    const record = await on.store.environments.get(alice, THIS_COMPUTER_ID)
    expect(record).toMatchObject({ provider: 'host', status: 'connected', provider_metadata: { tier: 't1', name: 'This computer' } })
    expect(record?.provider_metadata['workspace_directory']).toBe(join(on.root, 'local', 'this-computer'))
    expect((await stat(record!.provider_metadata['workspace_directory']!)).isDirectory()).toBe(true)
    const off = await setup({ host: false })
    expect(await off.routes.ensureDefaultComputer(alice)).toBeUndefined()
    expect(await off.store.environments.get(alice, THIS_COMPUTER_ID)).toBeUndefined()
  })

  it('a refused folder answers 422 with its reason, and a new folder asks for approval once', async () => {
    const { routes, home, data, store } = await setup()
    const proj = join(home, 'proj')
    await mkdir(proj)
    expect(await reasonOf(routes.provisionEnvironment(alice, { provider: 'host', workspace_directory: '/' }))).toEqual({ status: 422, code: 'folder_refused', reason: 'root' })
    expect(await reasonOf(routes.provisionEnvironment(alice, { provider: 'host', workspace_directory: home }))).toEqual({ status: 422, code: 'folder_refused', reason: 'home' })
    expect(await reasonOf(routes.provisionEnvironment(alice, { provider: 'host', workspace_directory: data }))).toEqual({ status: 422, code: 'folder_refused', reason: 'data' })
    expect(await reasonOf(routes.provisionEnvironment(alice, { provider: 'host', workspace_directory: join(home, 'nope') }))).toEqual({ status: 422, code: 'folder_refused', reason: 'missing' })
    // Valid but never used: needs the person's approval.
    expect(await reasonOf(routes.provisionEnvironment(alice, { provider: 'host', workspace_directory: proj }))).toEqual({ status: 409, code: 'folder_needs_approval', folder: proj })
    const made = await routes.provisionEnvironment(alice, { provider: 'host', workspace_directory: proj, approved: true })
    expect(made).toMatchObject({ provider: 'host', provider_metadata: { workspace_directory: proj, tier: 't1' } })
    // Used before: no approval needed the second time.
    expect(await reasonOf(routes.provisionEnvironment(alice, { provider: 'host', workspace_directory: proj }))).toBe('accepted')
    expect((await store.environments.list(alice, { limit: 10 })).data).toHaveLength(2)
  })

  it('gives each new sandbox without a chosen folder one of its own', async () => {
    const { routes, root } = await setup()
    const folders = await Promise.all(['Data: a/b?', 'Data: a/b?', undefined].map(async name => (await routes.provisionEnvironment(alice, { provider: 'host', ...(name === undefined ? {} : { name }) })).provider_metadata['workspace_directory']!))
    expect(new Set(folders).size).toBe(3)
    const base = join(root, 'local', 'this-computer', 'sandboxes')
    expect(folders[0]!.slice(base.length + 1)).toMatch(/^data-a-b-[0-9a-f]{6}$/)
    expect(folders[2]!.slice(base.length + 1)).toMatch(/^sandbox-[0-9a-f]{6}$/)
    for (const folder of folders) expect((await stat(folder)).isDirectory()).toBe(true)
  })

  it('forgetting an environment leaves the person\'s folder and its files alone', async () => {
    const { routes, home, sandboxes } = await setup()
    const proj = join(home, 'proj')
    await mkdir(proj)
    await writeFile(join(proj, 'keep.txt'), 'mine')
    const made = await routes.provisionEnvironment(alice, { provider: 'host', workspace_directory: proj, approved: true })
    const record = { id: made.id, object: 'environment' as const, status: 'connected' as const, provider: 'host', provider_metadata: made.provider_metadata, created_at: 1 }
    const provider = sandboxes.require('host')
    await provider.destroy(record)
    expect((await stat(join(proj, 'keep.txt'))).isFile()).toBe(true)
    // The folder's files are reached the way any environment's are, and a path out of it is refused.
    expect(new TextDecoder().decode(await provider.readFile(record, 'keep.txt'))).toBe('mine')
    await expect(provider.readFile(record, '../outside.txt')).rejects.toThrow(/escapes/u)
    await expect(provider.writeFile(record, '/etc/x', new Uint8Array())).resolves.toBeUndefined()
    expect((await stat(join(proj, 'etc', 'x'))).isFile()).toBe(true)
  })

  it('tier t1 is the default; an unavailable t1 fails closed instead of falling to t0', async () => {
    expect(resolveTier({ confinement: { available: true }, t0: false })).toBe('t1')
    expect(() => resolveTier({ confinement: { available: false, reason: 'no landlock' }, t0: true })).toThrow(TierUnavailableError)
    expect(() => resolveTier({ requested: 't0', confinement: { available: true }, t0: false })).toThrow(/not available/u)
    expect(resolveTier({ requested: 't0', confinement: { available: false }, t0: true })).toBe('t0')
    const { routes, home } = await setup({ confinement: { available: false, reason: 'no sandbox' } })
    const proj = join(home, 'p')
    await mkdir(proj)
    expect(await reasonOf(routes.provisionEnvironment(alice, { provider: 'host', workspace_directory: proj, approved: true }))).toMatchObject({ status: 409, code: 'tier_unavailable' })
    expect(await reasonOf(routes.provisionEnvironment(alice, { provider: 'host', tier: 't0' }))).toMatchObject({ status: 409, code: 'tier_unavailable' })
  })

  it('a bot\'s default computer on the local edition is This computer, in its own folder', async () => {
    const { routes, store } = await setup()
    const computers = new BotComputers({ store, services: nowhere, thisComputer: owner => routes.ensureDefaultComputer(owner), provision: async () => { throw new Error('no sandbox here') } })
    const bot = await createBlankBot(store, alice, { model: 'deepseek-chat', name: 'Wren' })
    const environment = await computers.environmentFor(alice, bot.id)
    expect(environment).toBe(THIS_COMPUTER_ID)
    expect((await store.environments.get(alice, THIS_COMPUTER_ID))?.provider_metadata[SHARED_MARKER]).toBe('1')
    expect(await computers.directoryFor(alice, bot.id, THIS_COMPUTER_ID)).toBe('bots/wren')
    // The main bot is "on the server", which here is this computer: it works there too, and the list says so.
    await ensureAgentryBot(store, alice, 'deepseek-chat')
    expect(await computers.environmentFor(alice, AGENTRY_BOT_ID)).toBe(THIS_COMPUTER_ID)
    const rows = await listBotComputers(store, alice, async () => undefined, { environmentId: THIS_COMPUTER_ID, services: nowhere })
    expect(rows.map(row => [row.name, row.state, row.environment_id])).toEqual([['This computer', 'ready', THIS_COMPUTER_ID], ['This computer', 'ready', THIS_COMPUTER_ID]])
    // Without the local edition a bot with no sandbox service still works on the server.
    const server = new BotComputers({ store, services: nowhere, provision: async () => { throw new Error('no sandbox here') } })
    expect(await server.environmentFor(alice, bot.id)).toBeUndefined()
  })
})
