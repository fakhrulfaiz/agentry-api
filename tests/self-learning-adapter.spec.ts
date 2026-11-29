import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { OwnerId } from '../src/auth/authenticator.ts'
import type { InstallDeps } from '../src/skills/install.ts'
import { skillDir } from '../src/skills/disk.ts'
import type { LearningPrincipal, LearningSkillSink, SkillProposal } from '../src/self-learning/contract.ts'
import { apply } from '../src/index.ts'
import { MemoryStore } from './support/memory-store.ts'
import { createSelfLearningAdapter, installSelfLearningAdapter } from '../src/self-learning-adapter.ts'

const ownerA = 'owner_a' as OwnerId
const ownerB = 'owner_b' as OwnerId
const proposal: SkillProposal = {
  name: 'review-contracts',
  description: 'Review contracts before shipping',
  body: 'Read every contract before shipping.',
  provenance: { sessionId: 'sess_1', model: 'test-model', at: '2026-11-29T00:00:00Z', trigger: 'user' },
}
const principal: LearningPrincipal = { kind: 'owner', id: ownerA }

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function installDeps(store: MemoryStore): { deps: InstallDeps; root: string; invalidate: ReturnType<typeof vi.fn> } {
  const root = mkdtempSync(join(tmpdir(), 'self-learning-adapter-'))
  roots.push(root)
  const invalidate = vi.fn()
  return {
    root,
    invalidate,
    deps: { store, root, reserved: () => new Set(['builtin']), invalidate },
  }
}

function fakeContext(initial: ReadonlyMap<string, unknown> = new Map()): {
  ctx: Context
  services: Map<string, unknown>
  listeners: Map<string, Array<() => void>>
  provides: string[]
  hooks: string[]
} {
  const services = new Map(initial)
  const listeners = new Map<string, Array<() => void>>()
  const provides: string[] = []
  const hooks: string[] = []
  const ctx = {
    // Cordis reflection answers a presence question without resolving a fiber.
    reflect: {
      _getImpl: (name: string) => services.has(name) ? { name, value: services.get(name) } : undefined,
    },
    get: (name: string, strict?: boolean) => {
      const value = services.get(name)
      if (value === undefined && strict === true) throw new Error(`cannot get property "${name}" without inject`)
      return value
    },
    provide: (name: string, value: unknown) => {
      provides.push(name)
      services.set(name, value)
      return () => { services.delete(name) }
    },
    on: (name: string, listener: () => void) => {
      hooks.push(name)
      const current = listeners.get(name) ?? []
      current.push(listener)
      listeners.set(name, current)
      return () => { listeners.set(name, (listeners.get(name) ?? []).filter(item => item !== listener)) }
    },
    effect(fn: () => unknown) {
      const result = fn()
      if (result instanceof Promise) void result.catch(() => undefined)
      return result
    },
    inject() { return () => {} },
    webServer: { register: vi.fn(() => () => {}) },
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
  }
  return { ctx: ctx as unknown as Context, services, listeners, provides, hooks }
}

async function addSession(store: MemoryStore, id: string, owner: OwnerId): Promise<void> {
  await store.ensureOwner(owner)
  await store.sessions.insert({
    id,
    ownerId: owner,
    agentId: null,
    environmentId: null,
    projectId: null,
    dshSessionId: id,
    status: 'idle',
    lastError: null,
    model: 'test-model',
    reasoningEffort: null,
    body: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
}

function ownerFor(store: MemoryStore): (id: string) => Promise<OwnerId | undefined> {
  return async (id) => (await store.sessions.get(id, 'any'))?.ownerId
}

describe('self-learning API adapter', () => {
  it('takes the owner only from the server-side session index row', async () => {
    const store = new MemoryStore()
    await addSession(store, 'sess_1', ownerA)
    await addSession(store, 'sess_2', ownerB)
    const ownerLookup = vi.fn(ownerFor(store))
    const { ctx } = fakeContext()
    const adapter = createSelfLearningAdapter(ctx, {
      ownerFor: ownerLookup,
      installDeps: () => installDeps(store).deps,
    })

    // A decoy event-shaped object carries a different owner than the index row.
    const session = { id: 'sess_1', header: { ownerId: ownerB }, data: { ownerId: ownerB } }
    const principal = await adapter.identity.principalFor(session)
    expect(principal).toEqual({ kind: 'owner', id: ownerA })
    expect(ownerLookup).toHaveBeenCalledWith('sess_1')

    await expect(adapter.identity.principalFor({ id: 'sess_2' })).resolves.toEqual({ kind: 'owner', id: ownerB })
    await expect(adapter.identity.principalFor({ id: 'missing' })).rejects.toThrow(/server-side owner/u)
    await expect(adapter.identity.principalFor({})).rejects.toThrow(/no id/u)
  })

  it('stages a pending_review library skill owned by the principal and returns its id and location', async () => {
    const store = new MemoryStore()
    const { deps, root, invalidate } = installDeps(store)
    const { ctx } = fakeContext()
    const adapter = createSelfLearningAdapter(ctx, {
      ownerFor: ownerFor(store),
      installDeps: () => deps,
    })

    const result = await adapter.sink.stage(principal, proposal)

    expect(result).toEqual({ id: expect.stringMatching(/^skill_[0-9a-f]{32}$/u), location: skillDir(root, { owner: ownerA, scope: 'library', agent_id: null, name: proposal.name }) })
    const rows = await store.skills.list(ownerA)
    expect(rows).toEqual([expect.objectContaining({
      owner: ownerA,
      scope: 'library',
      agent_id: null,
      name: proposal.name,
      description: proposal.description,
      source: 'chat',
      origin: null,
      status: 'pending_review',
    })])
    const staged = readFileSync(join(result.location, 'SKILL.md'), 'utf8')
    expect(staged).toContain(`name: ${proposal.name}`)
    expect(staged).toContain(proposal.body)
    expect(invalidate).not.toHaveBeenCalled()
    expect((await store.skills.list(ownerB, { status: 'active' }))).toEqual([])
    expect(readdirSync(root)).toEqual([expect.stringMatching(/^[A-Za-z0-9_-]+$/u)])
  })

  it('never activates a skill and never writes skills.dir itself', async () => {
    const store = new MemoryStore()
    const { deps, root, invalidate } = installDeps(store)
    const { ctx } = fakeContext()
    const adapter = createSelfLearningAdapter(ctx, { ownerFor: ownerFor(store), installDeps: () => deps })

    await adapter.sink.stage(principal, proposal)

    expect(invalidate).not.toHaveBeenCalled()
    expect(await store.skills.list(ownerA, { status: 'active' })).toEqual([])
    // stageSkill is the only writer: one SKILL.md in the new library folder, nothing else.
    expect(readdirSync(join(root, 'owner_a', 'library', proposal.name))).toEqual(['SKILL.md'])
    const source = readFileSync(new URL('../src/self-learning-adapter.ts', import.meta.url), 'utf8')
    expect(source).not.toContain('activateSkill')
    expect(source).not.toMatch(/\b(?:writeFile|mkdir|rm)\s*\(/u)
  })

  it('records a duplicate name as a rejected proposal without throwing into the chat flow', async () => {
    const store = new MemoryStore()
    const { deps } = installDeps(store)
    const insertProposal = vi.fn(async (owner: LearningPrincipal, value: SkillProposal, options: { status?: string } = {}) => ({
      id: 'prop_rejected',
      principal: owner,
      status: options.status,
      proposal: value,
      createdAt: '2026-11-29T00:00:00Z',
      updatedAt: '2026-11-29T00:00:00Z',
    }))
    const services = new Map<string, unknown>([['selfLearning', { store: { insertProposal } }]])
    const warn = vi.fn()
    const harness = fakeContext(services)
    const dispose = installSelfLearningAdapter(harness.ctx, { ownerFor: ownerFor(store), installDeps: () => deps, warn })
    const sink = harness.services.get('learningSkillSink') as LearningSkillSink

    await expect(sink.stage(principal, proposal)).resolves.toEqual(expect.objectContaining({ id: expect.stringMatching(/^skill_/u) }))
    await expect(sink.stage(principal, proposal)).resolves.toEqual({ id: 'prop_rejected', location: `rejected:${proposal.name}` })

    expect(insertProposal).toHaveBeenCalledWith(principal, proposal, expect.objectContaining({ status: 'rejected' }))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('duplicate'))
    expect(await store.skills.list(ownerA)).toHaveLength(1)
    dispose()
  })

  it('provides both optional services only when the plugin is present, without new event hooks', () => {
    const absent = fakeContext()
    const config = {
      auth: { mode: 'development' as const, devKey: { key: 'k', owner: 'dev', admin: true } },
      prefix: '/v1',
      workspaces: '/tmp/agentry-adapter-spec',
      database: { url: 'postgres://agentry@127.0.0.1:1/agentry' },
      skills: { cacheTtlSeconds: 60, dir: '/tmp/agentry-skills', builtinDir: '/tmp/builtins', workspaceSkills: false },
      commands: { cacheTtlSeconds: 60, allow: ['goal', 'plan', 'compact', 'export'] },
      composio: { serverLabel: 'composio', approvalVerbs: ['SEND'], approvalSlugs: [], mcpUrl: 'https://connect.composio.dev/mcp' },
      browser: { default: false, liveFps: 4 },
      uploads: { maxFileBytes: 1, maxFilesPerMessage: 1, maxMessageBytes: 1, maxStagedBytesPerOwner: 1, stagedTtlMinutes: 1, sweepIntervalMinutes: 1, allowedMediaTypes: ['text/plain'] },
    }
    apply(absent.ctx, config)
    expect(absent.provides).toEqual([])
    expect(absent.hooks).toContain('session/event')
    const baseline = absent.hooks.length

    const present = fakeContext(new Map([['selfLearning', { version: 1 }]]))
    apply(present.ctx, config)
    expect(present.provides).toEqual(['learningIdentity', 'learningSkillSink'])
    expect(present.hooks).toEqual(absent.hooks)
    expect(present.hooks).toHaveLength(baseline)
    expect(present.hooks.filter(name => name === 'session/event')).toHaveLength(absent.hooks.filter(name => name === 'session/event').length)
    // Booting without the plugin must not leave either service behind.
    expect(absent.services.has('learningIdentity')).toBe(false)
    expect(absent.services.has('learningSkillSink')).toBe(false)
  })

  it('the adapter installer itself adds no listeners', () => {
    const { ctx, hooks, services } = fakeContext(new Map([['selfLearning', { version: 1 }]]))
    installSelfLearningAdapter(ctx, {
      ownerFor: async () => undefined,
      installDeps: () => installDeps(new MemoryStore()).deps,
    })
    expect(hooks).toEqual([])
    expect([...services.keys()].sort()).toEqual(['learningIdentity', 'learningSkillSink', 'selfLearning'])
  })
})
