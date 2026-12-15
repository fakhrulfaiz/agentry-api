/** A chat that runs in a sandbox uses that sandbox's own skills (`.agents/skills`), narrowest scope first. */

import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId } from '../src/auth/authenticator.ts'
import type { EnvironmentRecord } from '../src/environment-types.ts'
import { SessionSetup } from '../src/gateway/session-setup.ts'
import { SandboxRegistry } from '../src/sandbox/registry.ts'
import type { SandboxProvider } from '../src/sandbox/contract.ts'
import { toWireSkill } from '../src/skills.ts'
import { SkillInvalidations } from '../src/skills/provider.ts'
import { resolveAgentSkills } from '../src/skills/resolve.ts'
import type { SandboxSkill } from '../src/skills/sandbox-skills.ts'
import type { SkillRow } from '../src/store/store.ts'
import { MemoryStore } from './support/memory-store.ts'

const OWNER = ownerId('test')
const md = (name: string, description = `${name} skill`) => `---\nname: ${name}\ndescription: ${description}\n---\n\nBody of ${name}.\n`
const enc = (text: string) => new TextEncoder().encode(text)
const skill = (name: string): SandboxSkill => ({ name, description: `${name} sandbox`, files: [], skill_md: md(name), dir: `/workspace/.agents/skills/${name}` })
const row = (n: number, name: string, extra: Partial<SkillRow> = {}): SkillRow => ({ id: `skill_${String(n).padStart(32, '0')}`, owner: OWNER, scope: 'library', agent_id: null, project_id: null, name, description: 'd', source: 'upload', origin: null, content_hash: 'h', has_scripts: false, status: 'active', created_at: n, updated_at: n, ...extra })

describe('resolveAgentSkills with sandbox skills', () => {
  const store = (rows: SkillRow[]) => ({ skills: { list: () => Promise.resolve(rows) } }) as never

  it('adds the sandbox skills; the narrowest scope wins a name (sandbox, project, agent, library)', async () => {
    const rows = [row(1, 'x'), row(2, 'y', { scope: 'project', project_id: 'p' }), row(3, 'z', { scope: 'agent', agent_id: 'a' }), row(4, 'keep')]
    const resolved = await resolveAgentSkills({ agent: { id: 'a', skills: { builtin: [], library: [row(1, 'x').id, row(4, 'keep').id] } }, owner: OWNER, store: store(rows), builtins: [], projectId: 'p', sandboxSkills: [skill('x'), skill('y'), skill('z')] })
    expect(resolved.sandbox.map(s => s.name)).toEqual(['x', 'y', 'z'])
    expect(resolved.installed.map(r => r.name)).toEqual(['keep'])
  })

  it('a sandbox skill never replaces a built-in', async () => {
    const resolved = await resolveAgentSkills({ agent: undefined, owner: OWNER, store: store([]), builtins: [{ name: 'create-agent', description: 'd', dir: '/b' }], sandboxSkills: [skill('create-agent'), skill('other')] })
    expect(resolved.sandbox.map(s => s.name)).toEqual(['other'])
  })

  it('is empty without sandbox skills', async () => {
    expect((await resolveAgentSkills({ agent: undefined, owner: OWNER, store: store([]), builtins: [] })).sandbox).toEqual([])
  })
})

it('a sandbox skill is a `sandbox` entry in the catalog', () => {
  expect(toWireSkill({ name: 'a', description: 'd', source: 'agentry-sandbox', provider: 'agentry' } as never)).toMatchObject({ name: 'a', kind: 'sandbox', source: 'agentry-sandbox' })
})

/** A provider whose files differ per environment record; `broken` environments throw. */
function fakeProvider(files: Record<string, Record<string, Uint8Array>>, broken = new Set<string>()): SandboxProvider {
  return {
    kind: 'sandbox',
    capabilities: { templateFields: [], files: true, exec: true },
    create: () => Promise.reject(new Error('unused')),
    status: () => Promise.resolve('connected'),
    destroy: () => Promise.resolve(),
    listFiles: (record) => { if (broken.has(record.id)) throw new Error('unreachable'); return Promise.resolve(Object.keys(files[record.id] ?? {}).sort()) },
    readFile: (record, path) => { const bytes = files[record.id]?.[path.replace(/^\/workspace\//u, '')]; return bytes === undefined ? Promise.reject(new Error('missing')) : Promise.resolve(bytes) },
    writeFile: () => Promise.resolve(),
  }
}

const env = (id: string): EnvironmentRecord => ({ id, object: 'environment', status: 'connected', provider: 'sandbox', provider_metadata: { workspace_directory: '/workspace' }, created_at: 1 })

async function session(files: Record<string, Record<string, Uint8Array>>, broken = new Set<string>()) {
  const store = new MemoryStore()
  await store.ensureOwner(OWNER)
  for (const id of ['env_a', 'env_b']) await store.environments.create(OWNER, env(id))
  await store.skills.insert(row(1, 'haiku'))
  const root = await mkdtemp(join(tmpdir(), 'sbx-chat-'))
  await mkdir(join(root, 'test', 'library', 'haiku'), { recursive: true })
  await writeFile(join(root, 'test', 'library', 'haiku', 'SKILL.md'), md('haiku'))
  const registry = new SandboxRegistry('sandbox')
  registry.register(fakeProvider(files, broken))
  const invalidations = new SkillInvalidations()
  const host = { store, builtinSkills: () => [], skillsRoot: root, skillInvalidations: invalidations, sandboxes: registry, sessionRegistry: { get: () => undefined }, ctx: { logger: { warn: vi.fn() } } }
  const setup = new SessionSetup(host as never)
  /** Mount the provider as a session would and return its catalog and loader. */
  const mount = async (sessionId: string, environmentId?: string) => {
    let create: ((control: unknown) => { list(o: unknown): Promise<any[]>; get(c: unknown, o: unknown): Promise<any> }) | undefined
    const agentCtx = { get: () => ({ registerProvider: (fn: typeof create) => { create = fn; return () => undefined } }), effect: () => undefined } as unknown as Context
    setup.mountAgentrySkills(agentCtx, 'agent_none', OWNER, { sessionId, ...(environmentId === undefined ? {} : { environmentId }) })
    const provider = create!({ signal: new AbortController().signal, invalidate: () => undefined })
    return { names: async () => (await provider.list({})).map(c => [c.name, c.source]), load: async (name: string) => provider.get((await provider.list({})).find(c => c.name === name), {}) }
  }
  return { mount, invalidations, files }
}

const A_FILES = { env_a: { '.agents/skills/a/SKILL.md': enc(md('a')), '.agents/skills/a/scripts/go.sh': enc('echo') } }

describe('a chat in a sandbox', () => {
  it('lists its sandbox skills and loads their text; other chats do not see them', async () => {
    const s = await session(A_FILES)
    const inA = await s.mount('sess_1', 'env_a')
    expect(await inA.names()).toEqual([['haiku', 'agentry-library'], ['a', 'agentry-sandbox']])
    const loaded = await inA.load('a')
    expect(loaded.content).toBe('Body of a.\n')
    expect(loaded.resourceBase).toEqual({ kind: 'directory', path: '/workspace/.agents/skills/a' })
    expect(await (await s.mount('sess_2')).names()).toEqual([['haiku', 'agentry-library']])
    expect(await (await s.mount('sess_3', 'env_b')).names()).toEqual([['haiku', 'agentry-library']])
  })

  it('a sandbox that cannot be read still starts the chat with its other skills', async () => {
    const s = await session(A_FILES, new Set(['env_a']))
    expect(await (await s.mount('sess_1', 'env_a')).names()).toEqual([['haiku', 'agentry-library']])
  })

  it('reads the sandbox once, and again after the chat starts a turn', async () => {
    const files: Record<string, Record<string, Uint8Array>> = { env_a: { ...A_FILES.env_a } }
    const s = await session(files)
    const inA = await s.mount('sess_1', 'env_a')
    expect((await inA.names()).map(n => n[0])).toEqual(['haiku', 'a'])
    files['env_a']!['.agents/skills/b/SKILL.md'] = enc(md('b'))
    expect((await inA.names()).map(n => n[0])).toEqual(['haiku', 'a'])
    s.invalidations.refreshSession('sess_1')
    expect((await inA.names()).map(n => n[0])).toEqual(['haiku', 'a', 'b'])
  })
})
