/** The folder routes of the local edition through the whole gateway: check, create, and the server edition unchanged. */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId, type Authenticator } from '../src/auth/authenticator.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { resolveFeatures } from '../src/features.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { createHostProvider } from '../src/local/computer.ts'
import { SandboxRegistry } from '../src/sandbox/registry.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { fakeLlm } from './support/fake-model.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const servers: Server[] = []
const dirs: string[] = []
const auth: Authenticator = { authenticate: () => Promise.resolve({ ok: true as const, principal: { owner: ownerId('local'), roles: new Set(['agentry-user' as const]) } }) }

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) })))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function start(localEdition: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'agentry-fr-'))
  dirs.push(root)
  const home = join(root, 'home')
  mkdirSync(join(home, 'proj'), { recursive: true })
  const sandboxes = new SandboxRegistry('local')
  sandboxes.register(createLocalProvider(join(root, 'ws')))
  if (localEdition) sandboxes.register(createHostProvider({ dataDir: join(root, 'data'), home, defaultFolder: owner => join(root, 'ws', owner, 'this-computer') }))
  const ctx = { llm: fakeLlm(), logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }, agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) } } as unknown as Context
  const api = new AgentsGateway(ctx, auth, '/v1', new MemoryStore(), new SessionRegistry(), {
    ...testGatewayOptions(createLocalProvider(join(root, 'ws')), new FakeSessionQuery()),
    features: resolveFeatures({ env: 'bots' }),
    server: { id: '3f2b7a1e-5c4d-4e8f-9a6b-0d1e2f3a4b5c', label: 'x', version: '1' },
    sandboxes,
  })
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  const call = async (path: string, body?: unknown) => {
    const res = await fetch(`${origin}/v1${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'openai-beta': 'agents=v1' }, body: JSON.stringify(body) })
    return { status: res.status, body: await res.json().catch(() => undefined) as any }
  }
  return { call, home, root }
}

describe('folder routes on the local edition', () => {
  it('a refused folder answers 422 with its reason', async () => {
    const { call, home } = await start(true)
    for (const [path, reason] of [['/', 'root'], [home, 'home'], ['/etc', 'system'], ['relative/dir', 'relative']] as const) {
      const created = await call('/agents/environments', { provider: 'host', workspace_directory: path, approved: true })
      expect(created.status).toBe(422)
      expect(created.body.error).toMatchObject({ code: 'folder_refused', reason })
    }
  })

  it('a good folder asks for approval on first use only', async () => {
    const { call, home } = await start(true)
    const proj = join(home, 'proj')
    expect((await call('/agents/environments', { provider: 'host', workspace_directory: proj })).body.error.code).toBe('folder_needs_approval')
    const made = await call('/agents/environments', { provider: 'host', workspace_directory: proj, approved: true })
    expect(made.status).toBe(201)
    expect(made.body.provider_metadata.workspace_directory).toBe(proj)
    expect((await call('/agents/environments', { provider: 'host', workspace_directory: proj })).status).toBe(201)
    const listed = await call('/agents/environments')
    expect(listed.body.data.map((env: { id: string }) => env.id)).toContain('env_this_computer')
    expect((await call('/agents/server')).body.data.capabilities.hostFolders).toBe(true)
  })

  it('the server edition has no host capability and no host provider', async () => {
    const { call } = await start(false)
    expect((await call('/agents/server')).body.data.capabilities.hostFolders).toBeUndefined()
    expect((await call('/agents/environments', { provider: 'host' })).status).toBe(400)
    const listed = await call('/agents/environments')
    expect(listed.body.data).toEqual([])
  })
})
