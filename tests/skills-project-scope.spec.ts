/** Project skills: scope `project` in the resolver and the install routes, and the project archive/restore. */

import { mkdtemp } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { ownerId, type Principal } from '../src/auth/authenticator.ts'
import { resolveAgentSkills } from '../src/skills/resolve.ts'
import type { SkillRow, Store } from '../src/store/store.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const OWNER = ownerId('test')
const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve() }) })))
})

const twoOwners = {
  authenticate: (req: { headers: Record<string, string | string[] | undefined> }) => Promise.resolve({ ok: true, principal: { owner: ownerId(String(req.headers['x-owner'] ?? 'test')), roles: new Set(['agentry-user']) } as unknown as Principal }),
}

const id = (n: number) => `skill_${String(n).padStart(32, '0')}`
function row(n: number, extra: Partial<SkillRow> = {}): SkillRow {
  return { id: id(n), owner: OWNER, scope: 'library', agent_id: null, project_id: null, name: `s-${String(n)}`, description: 'd', source: 'upload', origin: null, content_hash: 'h', has_scripts: false, status: 'active', created_at: n, updated_at: n, ...extra }
}
const project = (n: number, projectId: string, extra: Partial<SkillRow> = {}) => row(n, { scope: 'project', project_id: projectId, name: `p-${String(n)}`, ...extra })

async function storeWith(rows: SkillRow[]) {
  const store = new MemoryStore()
  await store.ensureOwner(OWNER)
  for (const r of rows) await store.skills.insert(r)
  return store
}
const installed = async (store: Store, projectId: string | null | undefined, agent?: { id: string; skills: null }) =>
  (await resolveAgentSkills({ agent, owner: OWNER, store, builtins: [], ...(projectId === undefined ? {} : { projectId }) })).installed.map(r => r.name)

describe('resolveAgentSkills with a project', () => {
  it('gives a chat its own project skills and nothing from another project or without a project', async () => {
    const store = await storeWith([project(1, 'proj_a'), project(2, 'proj_b'), row(3)])
    expect(await installed(store, 'proj_a')).toEqual(['s-3', 'p-1'])
    expect(await installed(store, 'proj_b')).toEqual(['s-3', 'p-2'])
    expect(await installed(store, null)).toEqual(['s-3'])
    expect(await installed(store, undefined)).toEqual(['s-3'])
  })

  it('adds project skills for a saved agent that has its own selection', async () => {
    const store = await storeWith([project(1, 'proj_a')])
    expect(await installed(store, 'proj_a', { id: 'agent_a', skills: null })).toEqual(['p-1'])
    expect(await installed(store, null, { id: 'agent_a', skills: null })).toEqual([])
  })

  it('a project skill replaces a library skill of the same name', async () => {
    const lib = row(1, { name: 'same' })
    const proj = project(2, 'proj_a', { name: 'same' })
    const fake = { skills: { list: () => Promise.resolve([lib, proj]) } } as unknown as Store
    const result = await resolveAgentSkills({ agent: undefined, owner: OWNER, store: fake, builtins: [], projectId: 'proj_a' })
    expect(result.installed.map(r => [r.name, r.scope])).toEqual([['same', 'project']])
  })

  it('an archived project skill is not used', async () => {
    const store = await storeWith([project(1, 'proj_a', { lifecycle: 'archived' })])
    expect(await installed(store, 'proj_a')).toEqual([])
  })
})

async function start() {
  const store = new MemoryStore()
  await store.ensureOwner(ownerId('test'))
  await store.ensureOwner(ownerId('other'))
  const root = await mkdtemp(join(tmpdir(), 'skill-project-'))
  const ctx = { logger: { warn: vi.fn() }, get: () => undefined, agents: { get: () => undefined } } as unknown as Context
  const options = { ...testGatewayOptions(createLocalProvider(join(root, 'ws')), new FakeSessionQuery()), workspacesRoot: join(root, 'ws'), skills: () => undefined, skillsTtlMs: 0, skillsRoot: join(root, 'skills'), builtinSkills: () => [] }
  const api = new AgentsGateway(ctx, twoOwners as never, '/v1', store, new SessionRegistry(), options)
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1/agents`
  const call = async (method: string, path: string, body?: unknown, owner = 'test') => {
    const res = await fetch(`${base}${path}`, { method, headers: { 'x-owner': owner, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: res.status, body: await res.json() as any }
  }
  return { store, call }
}

const written = (name: string, projectId: string) => ({ scope: 'project', project_id: projectId, name, description: `${name} skill`, body: `Do ${name}.` })

describe('project skill routes', () => {
  it('creates, lists and views a project skill; a foreign project is 404', async () => {
    const { call } = await start()
    const proj = (await call('POST', '/projects', { name: 'Site', agent_id: 'a', environment: { type: 'local', workspace_directory: '/tmp/x' } })).body
    const made = await call('POST', '/skills', written('house-style', proj.id))
    expect(made.status).toBe(201)
    expect(made.body).toMatchObject({ scope: 'project', project_id: proj.id, agent_id: null })
    const list = await call('GET', `/skills/installed?scope=project&project_id=${proj.id}`)
    expect(list.body.data.map((s: { name: string }) => s.name)).toEqual(['house-style'])
    expect((await call('GET', '/skills/view/house-style')).body).toMatchObject({ kind: 'project', name: 'house-style' })
    expect((await call('POST', '/skills', written('x', proj.id), 'other')).status).toBe(404)
    expect((await call('GET', `/skills/installed?scope=project&project_id=${proj.id}`, undefined, 'other')).body.data).toEqual([])
    expect((await call('POST', '/skills', written('y', 'proj_missing'))).status).toBe(404)
    expect((await call('POST', '/skills', { scope: 'project', name: 'z', description: 'd', body: 'b' })).status).toBe(400)
  })

  it('archiving a project archives its skills and unarchiving restores them', async () => {
    const { call, store } = await start()
    const proj = (await call('POST', '/projects', { name: 'Site', agent_id: 'a', environment: { type: 'local', workspace_directory: '/tmp/x' } })).body
    await call('POST', '/skills', written('house-style', proj.id))
    await call('POST', '/skills', { scope: 'library', name: 'lib', description: 'd', body: 'b' })
    await call('POST', `/projects/${proj.id}/archive`)
    expect(await installed(store, proj.id)).toEqual(['lib'])
    await call('POST', `/projects/${proj.id}/unarchive`)
    expect(await installed(store, proj.id)).toEqual(['lib', 'house-style'])
  })

  it('deleting a project archives its skills; they never join the library', async () => {
    const { call, store } = await start()
    const proj = (await call('POST', '/projects', { name: 'Site', agent_id: 'a', environment: { type: 'local', workspace_directory: '/tmp/x' } })).body
    await call('POST', '/skills', written('house-style', proj.id))
    expect((await call('DELETE', `/projects/${proj.id}`)).status).toBe(200)
    const rows = await store.skills.list(OWNER)
    expect(rows.map(r => [r.name, r.scope, r.lifecycle])).toEqual([['house-style', 'project', 'archived']])
    expect(await installed(store, null)).toEqual([])
  })
})
