/** Sandbox skills: `.agents/skills` read through an environment's file provider, and the read-only routes. */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { AgentsGateway } from '../src/gateway.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { ownerId, type Principal } from '../src/auth/authenticator.ts'
import type { EnvironmentRecord } from '../src/environment-types.ts'
import type { SandboxProvider } from '../src/sandbox/contract.ts'
import { listSandboxSkills } from '../src/skills/sandbox-skills.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve() }) })))
})

const md = (name: string, description = `${name} skill`) => `---\nname: ${name}\ndescription: ${description}\n---\n\nDo ${name}.\n`
const enc = (text: string) => new TextEncoder().encode(text)

/** An in-memory provider over a path -> bytes map; `broken` makes every call throw. */
function fakeProvider(files: Record<string, Uint8Array>, state = { broken: false }): SandboxProvider {
  const guard = () => { if (state.broken) throw new Error('sandbox is stopped') }
  return {
    kind: 'fake',
    capabilities: { templateFields: [], files: true, exec: false },
    create: () => Promise.reject(new Error('unused')),
    status: () => Promise.resolve('connected' as const),
    destroy: () => Promise.resolve(),
    listFiles: () => { guard(); return Promise.resolve(Object.keys(files).sort()) },
    readFile: (_record, path) => { guard(); const bytes = files[path.replace(/^\/workspace\//u, '')]; return bytes === undefined ? Promise.reject(new Error(`no ${path}`)) : Promise.resolve(bytes) },
    writeFile: () => Promise.resolve(),
  }
}

const WORKSPACE: Record<string, Uint8Array> = {
  'README.md': enc('hi'),
  '.agents/skills/a/SKILL.md': enc(md('a', 'Does a')),
  '.agents/skills/a/scripts/run.py': enc('print(1)'),
  '.agents/skills/a/notes.md': enc('notes'),
  '.agents/skills/a/node_modules/x/index.js': enc('x'),
  '.agents/skills/b/notes.md': enc('no skill file'),
  '.agents/skills/c/SKILL.md': enc('no frontmatter at all'),
  '.agents/skills/d/SKILL.md': enc('---\nname: [oops\n---\n'),
}

const record = (id = 'env_1'): EnvironmentRecord => ({ id, object: 'environment', status: 'connected', provider: 'fake', provider_metadata: {}, created_at: 1 })

describe('listSandboxSkills', () => {
  it('lists only valid skills and reads their files and SKILL.md', async () => {
    const skills = await listSandboxSkills(fakeProvider(WORKSPACE), record())
    expect(skills.map(s => s.name)).toEqual(['a'])
    expect(skills[0]).toMatchObject({ description: 'Does a', skill_md: md('a', 'Does a') })
    expect(skills[0]!.files).toEqual([{ path: 'SKILL.md', bytes: md('a', 'Does a').length }, { path: 'notes.md', bytes: 5 }, { path: 'scripts/run.py', bytes: 8 }])
  })

  it('is empty when there is no skills folder', async () => {
    expect(await listSandboxSkills(fakeProvider({ 'README.md': enc('x') }), record())).toEqual([])
  })

  it('reads at most 200 files and skips a skill file over 1 MB', async () => {
    const many: Record<string, Uint8Array> = { '.agents/skills/big/SKILL.md': enc(md('big')) }
    for (let i = 0; i < 300; i += 1) many[`.agents/skills/big/f${String(i).padStart(3, '0')}.txt`] = enc('x')
    const [skill] = await listSandboxSkills(fakeProvider(many), record())
    expect(skill!.files).toHaveLength(200)
    const huge = { '.agents/skills/h/SKILL.md': new Uint8Array(1024 * 1024 + 1) }
    expect(await listSandboxSkills(fakeProvider(huge), record())).toEqual([])
  })

  it('propagates a provider failure', async () => {
    await expect(listSandboxSkills(fakeProvider(WORKSPACE, { broken: true }), record())).rejects.toThrow('stopped')
  })
})

async function start(state = { broken: false }) {
  const store = new MemoryStore()
  for (const o of ['test', 'other']) await store.ensureOwner(ownerId(o))
  await store.environments.create(ownerId('test'), record())
  const auth = { authenticate: (req: { headers: Record<string, string | string[] | undefined> }) => Promise.resolve({ ok: true, principal: { owner: ownerId(String(req.headers['x-owner'] ?? 'test')), roles: new Set(['agentry-user']) } as unknown as Principal }) }
  const ctx = { logger: { warn: vi.fn() }, get: () => undefined, agents: { get: () => undefined } } as unknown as Context
  const api = new AgentsGateway(ctx, auth as never, '/v1', store, new SessionRegistry(), testGatewayOptions(fakeProvider(WORKSPACE, state), new FakeSessionQuery()))
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1/agents/environments`
  return async (path: string, owner = 'test') => {
    const res = await fetch(`${base}${path}`, { headers: { 'x-owner': owner } })
    return { status: res.status, body: await res.json() as any }
  }
}

describe('sandbox skill routes', () => {
  it('lists, views and reads a file; a foreign environment is 404', async () => {
    const get = await start()
    const list = await get('/env_1/skills')
    expect(list.body).toEqual({ object: 'list', data: [{ name: 'a', description: 'Does a', has_scripts: true, files: 3 }] })
    const view = await get('/env_1/skills/a')
    expect(view.body).toMatchObject({ name: 'a', kind: 'sandbox', skill_md: md('a', 'Does a') })
    expect(view.body.files.map((f: { path: string }) => f.path)).toEqual(['SKILL.md', 'notes.md', 'scripts/run.py'])
    expect(await get('/env_1/skills/a/files/scripts/run.py')).toEqual({ status: 200, body: { path: 'scripts/run.py', bytes: 8, content: 'print(1)' } })
    expect((await get('/env_1/skills/zzz')).status).toBe(404)
    expect((await get('/env_1/skills/a/files/missing.md')).status).toBe(404)
    expect((await get('/env_1/skills/a/files/node_modules/x/index.js')).status).toBe(400)
    expect((await get('/env_1/skills/a/files/..%2F..%2FREADME.md')).status).toBe(400)
    for (const path of ['/env_1/skills', '/env_1/skills/a', '/env_1/skills/a/files/notes.md']) expect((await get(path, 'other')).status).toBe(404)
  })

  it('answers unavailable for a sandbox that cannot be read', async () => {
    const get = await start({ broken: true })
    expect(await get('/env_1/skills')).toEqual({ status: 200, body: { object: 'list', data: [], unavailable: true } })
    expect((await get('/env_1/skills/a')).status).toBe(503)
  })
})
