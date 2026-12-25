import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { OwnerId } from '../src/auth/authenticator.ts'
import type { InstallDeps } from '../src/skills/install.ts'
import { skillDir } from '../src/skills/disk.ts'
import { stageSkill } from '../src/skills/install.ts'
import { packageFromEditor } from '../src/skills/package.ts'
import type { LearningPrincipal, LearningSkillSink, SelfLearningService, SkillProposal } from '../src/self-learning/contract.ts'
import { openLearningStore, principalRoot } from '../src/self-learning/store.ts'
import plugin from '../src/self-learning.ts'
import { apply } from '../src/index.ts'
import { materializeAgent } from '../src/agent-records.ts'
import { MemoryStore } from './support/memory-store.ts'
import { createSelfLearningAdapter, installSelfLearningAdapter, provideSelfLearningApiHost, watchSelfLearningAdapter } from '../src/self-learning-adapter.ts'

const ownerA = 'owner_a' as OwnerId
const ownerB = 'owner_b' as OwnerId
const proposal: SkillProposal = {
  name: 'review-contracts',
  description: 'Review contracts before shipping',
  body: 'Read every contract before shipping.',
  provenance: { sessionId: 'sess_1', model: 'test-model', at: '2026-11-29T00:00:00Z', trigger: 'user' },
}
const principal: LearningPrincipal = { kind: 'owner', id: ownerA }
const target = { agentId: 'agent_1', memory: false, autoApprove: false }
const noAgent = { learningFor: async () => undefined }

async function addAgent(store: MemoryStore, owner: OwnerId = ownerA, id = 'agent_1'): Promise<void> {
  await store.ensureOwner(owner)
  await store.agents.create(owner, { ...materializeAgent({ model: 'm' }), id })
}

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
  listeners: Map<string, Array<(...args: unknown[]) => void>>
  provides: string[]
  hooks: string[]
} {
  const services = new Map(initial)
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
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
      for (const listener of [...(listeners.get('internal/service') ?? [])]) listener(name, value)
      return () => {
        services.delete(name)
        for (const listener of [...(listeners.get('internal/service') ?? [])]) listener(name, undefined)
      }
    },
    on: (name: string, listener: (...args: unknown[]) => void) => {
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
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), exporter: vi.fn() },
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
  it('scopes review-fork reads to one owner and one agent', async () => {
    const store = new MemoryStore()
    await addAgent(store)
    await addAgent(store, ownerA, 'agent_2')
    const { deps } = installDeps(store)
    const { ctx } = fakeContext()
    const adapter = createSelfLearningAdapter(ctx, {
      ownerFor: ownerFor(store),
      ...noAgent,
      installDeps: () => deps,
    })
    await adapter.sink.stage(principal, proposal, target)
    await adapter.sink.stage(principal, { ...proposal, name: 'other-agent-skill' }, { agentId: 'agent_2', memory: false, autoApprove: false })
    await adapter.notes.stage(principal, { kind: 'user', content: 'Likes short answers', provenance: proposal.provenance }, { ...target, memory: true })

    const listed = await adapter.reviewRead.list(principal, target)
    expect(listed.skills.map(skill => skill.name)).toEqual(['review-contracts'])
    expect(listed.notes).toEqual([expect.objectContaining({ kind: 'user', content: 'Likes short answers' })])
    const viewed = await adapter.reviewRead.viewSkill(principal, target, 'review-contracts')
    expect(viewed?.body).toContain(proposal.body)
    expect(await adapter.reviewRead.viewSkill(principal, target, 'other-agent-skill')).toBeUndefined()
    expect((await adapter.reviewRead.list({ kind: 'owner', id: ownerB }, target)).skills).toEqual([])
  })

  it('stages a patch next to its learned skill and refuses one for a locked skill', async () => {
    const store = new MemoryStore()
    await addAgent(store)
    const { deps } = installDeps(store)
    const { ctx } = fakeContext()
    const adapter = createSelfLearningAdapter(ctx, {
      ownerFor: ownerFor(store),
      ...noAgent,
      installDeps: () => deps,
    })
    const staged = await stageSkill(deps, ownerA, packageFromEditor({ name: 'review-contracts', description: 'Review contracts before shipping', body: '# Old\n\n1. Old.' }, new Set()), { scope: 'agent', agentId: 'agent_1' }, 'chat', null, 'active')
    const patch: SkillProposal = {
      ...proposal,
      name: staged.name,
      body: '# New\n\n1. Gather.\n2. Verify.',
      patch: { name: staged.name, reason: 'the user corrected a step' },
    }
    const result = await adapter.sink.stage(principal, patch, target)
    expect(result.id).toBe(staged.id)
    const rows = await store.skills.list(ownerA, { scope: 'agent', agentId: 'agent_1' })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.pending_patch).toMatchObject({ body: patch.body, reason: 'the user corrected a step', created_at: expect.any(Number) })

    await store.skills.update(staged.id, ownerA, { locked: true })
    await expect(adapter.sink.stage(principal, patch, target)).rejects.toThrow(/locked/)
  })

  it('applies a patch at once when the agent auto-approves and records the version', async () => {
    const store = new MemoryStore()
    await addAgent(store)
    const { deps, root } = installDeps(store)
    const { ctx } = fakeContext()
    const adapter = createSelfLearningAdapter(ctx, {
      ownerFor: ownerFor(store),
      ...noAgent,
      installDeps: () => deps,
    })
    const staged = await stageSkill(deps, ownerA, packageFromEditor({ name: 'review-contracts', description: 'Review contracts before shipping', body: '# Old\n\n1. Old.' }, new Set()), { scope: 'agent', agentId: 'agent_1' }, 'chat', null, 'active')
    const patch: SkillProposal = {
      ...proposal,
      name: staged.name,
      body: '# New\n\n1. Gather.\n2. Verify.',
      patch: { name: staged.name, reason: 'the user corrected a step' },
    }
    const result = await adapter.sink.stage(principal, patch, { ...target, autoApprove: true })
    expect(result.id).toBe(staged.id)
    expect((await store.skills.get(staged.id, ownerA))?.pending_patch).toBeUndefined()
    expect(await readFile(join(skillDir(root, staged), 'SKILL.md'), 'utf8')).toContain('# New')
    expect(await store.skillVersions.list(ownerA, staged.id)).toEqual([expect.objectContaining({ source: 'edited', body: patch.body, version: 1 })])
  })

  it('honours replace and remove actions from the review fork for one agent', async () => {
    const store = new MemoryStore()
    await addAgent(store)
    const { deps } = installDeps(store)
    const { ctx } = fakeContext()
    const adapter = createSelfLearningAdapter(ctx, {
      ownerFor: ownerFor(store),
      ...noAgent,
      installDeps: () => deps,
    })
    const notesTarget = { ...target, memory: true }
    const added = await adapter.notes.stage(principal, { kind: 'user', content: 'Likes short answers', provenance: proposal.provenance }, notesTarget)
    expect(added?.status).toBe('pending_review')
    const noteId = added?.id ?? ''
    expect(noteId).not.toBe('')

    const replaced = await adapter.notes.stage(principal, { kind: 'user', content: 'Likes brief answers', action: 'replace', id: noteId, provenance: proposal.provenance }, notesTarget)
    expect(replaced?.id).toBe(noteId)
    expect((await store.agentNotes.get(ownerA, 'agent_1', noteId))?.content).toBe('Likes brief answers')

    expect(await adapter.notes.stage(principal, { kind: 'user', content: '', action: 'remove', id: noteId, provenance: proposal.provenance }, notesTarget)).toEqual({ id: noteId, status: 'pending_review' })
    expect(await store.agentNotes.get(ownerA, 'agent_1', noteId)).toBeUndefined()
    // An unknown note id is a warning, not a turn failure.
    expect(await adapter.notes.stage(principal, { kind: 'user', content: '', action: 'remove', id: 'note_missing', provenance: proposal.provenance }, notesTarget)).toBeUndefined()
  })

  it('takes the owner only from the server-side session index row', async () => {
    const store = new MemoryStore()
    await addSession(store, 'sess_1', ownerA)
    await addSession(store, 'sess_2', ownerB)
    const ownerLookup = vi.fn(ownerFor(store))
    const { ctx } = fakeContext()
    const adapter = createSelfLearningAdapter(ctx, {
      ownerFor: ownerLookup,
      ...noAgent,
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

  it('stages a pending_review agent skill owned by the principal and returns its id and location', async () => {
    const store = new MemoryStore()
    await addAgent(store)
    const { deps, root, invalidate } = installDeps(store)
    const { ctx } = fakeContext()
    const adapter = createSelfLearningAdapter(ctx, {
      ownerFor: ownerFor(store),
      ...noAgent,
      installDeps: () => deps,
    })

    const result = await adapter.sink.stage(principal, proposal, target)

    expect(result).toEqual({ id: expect.stringMatching(/^skill_[0-9a-f]{32}$/u), location: skillDir(root, { owner: ownerA, scope: 'agent', agent_id: 'agent_1', name: proposal.name }) })
    const rows = await store.skills.list(ownerA)
    expect(rows).toEqual([expect.objectContaining({
      owner: ownerA,
      scope: 'agent',
      agent_id: 'agent_1',
      source_session_id: 'sess_1',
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
    await addAgent(store)
    const { deps, root, invalidate } = installDeps(store)
    const { ctx } = fakeContext()
    const adapter = createSelfLearningAdapter(ctx, { ownerFor: ownerFor(store), ...noAgent, installDeps: () => deps })

    await adapter.sink.stage(principal, proposal, target)

    expect(invalidate).not.toHaveBeenCalled()
    expect(await store.skills.list(ownerA, { status: 'active' })).toEqual([])
    // stageSkill is the only writer: one SKILL.md in the new agent folder, nothing else.
    expect(readdirSync(join(root, 'owner_a', 'agents', 'agent_1', proposal.name))).toEqual(['SKILL.md'])
    const source = readFileSync(new URL('../src/self-learning-adapter.ts', import.meta.url), 'utf8')
    expect(source).not.toContain('activateSkill')
    expect(source).not.toMatch(/\b(?:writeFile|mkdir|rm)\s*\(/u)
  })

  it('records a duplicate name through the contract method without a concrete store field or throwing into the chat flow', async () => {
    const store = new MemoryStore()
    await addAgent(store)
    const { deps } = installDeps(store)
    const recordRejected = vi.fn(async () => ({ id: 'prop_rejected', location: `rejected:${proposal.name}` }))
    // The fake exposes only the contract method: a concrete-class `store` field cannot be relied on.
    const service = { recordRejected }
    expect('store' in service).toBe(false)
    const harness = fakeContext(new Map<string, unknown>([['selfLearning', service as unknown as SelfLearningService]]))
    const warn = vi.fn()
    const dispose = installSelfLearningAdapter(harness.ctx, { ownerFor: ownerFor(store), ...noAgent, installDeps: () => deps, warn })
    const sink = harness.services.get('learningSkillSink') as LearningSkillSink

    await expect(sink.stage(principal, proposal, target)).resolves.toEqual(expect.objectContaining({ id: expect.stringMatching(/^skill_/u) }))
    await expect(sink.stage(principal, proposal, target)).resolves.toEqual({ id: 'prop_rejected', location: `rejected:${proposal.name}` })

    expect(recordRejected).toHaveBeenCalledWith({ ...principal, agentId: target.agentId }, proposal, 'duplicate skill name')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('duplicate'))
    expect(await store.skills.list(ownerA)).toHaveLength(1)
    dispose()
  })

  it('the plugin contract method records a rejected proposal row and audit reason', async () => {
    const storeRoot = mkdtempSync(join(tmpdir(), 'self-learning-contract-'))
    roots.push(storeRoot)
    const harness = fakeContext()
    const disposePlugin = plugin.apply(harness.ctx, { enabled: true, memoryDir: storeRoot })
    const service = harness.services.get('selfLearning') as SelfLearningService

    const result = await service.recordRejected(principal, proposal, 'duplicate skill name')
    const row = await openLearningStore(storeRoot).getProposal(result.id, principal)

    expect(result).toEqual({ id: expect.any(String), location: `rejected:${proposal.name}` })
    expect(row).toMatchObject({
      principal,
      status: 'rejected',
      location: `rejected:${proposal.name}`,
      proposal,
    })
    expect(await openLearningStore(storeRoot).listProposals(principal, 'rejected')).toEqual([expect.objectContaining({ id: result.id })])
    const audit = readFileSync(join(principalRoot(storeRoot, principal), 'audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    expect(audit).toEqual([expect.objectContaining({
      action: 'proposal-rejected',
      detail: { proposalId: result.id, reason: 'duplicate skill name' },
    })])
    disposePlugin()
  })

  it('provides only the host marker when the plugin is absent, and both optional services when present', () => {
    const absent = fakeContext()
    const config = {
      auth: { mode: 'development' as const, devKey: { key: 'k', owner: 'dev', admin: true } },
      prefix: '/v1',
      workspaces: '/tmp/agentry-adapter-spec',
      database: { url: 'postgres://agentry@127.0.0.1:1/agentry' },
      skills: { cacheTtlSeconds: 60, dir: '/tmp/agentry-skills', builtinDir: '/tmp/builtins', workspaceSkills: false },
      commands: { cacheTtlSeconds: 60, allow: ['goal', 'plan', 'compact', 'export'] },
      composio: { serverLabel: 'composio', approvalVerbs: ['SEND'], approvalSlugs: [], mcpUrl: 'https://connect.composio.dev/mcp' },
      workflow: { maxConcurrentSteps: 4, stepTimeoutMs: 1_800_000, scheduleTickMs: 30_000, maxStepsPerRun: 500 }, browser: { default: false, liveFps: 4 },
      channels: { enabled: false, adapters: {} },
      uploads: { maxFileBytes: 1, maxFilesPerMessage: 1, maxMessageBytes: 1, maxStagedBytesPerOwner: 1, stagedTtlMinutes: 1, sweepIntervalMinutes: 1, allowedMediaTypes: ['text/plain'] },
    }
    apply(absent.ctx, config)
    expect(absent.provides).toEqual(['agentrySelfLearningApi'])
    // Two pre-existing API listeners (index + approval bridge); the marker and
    // watcher add no `session/event` listener of their own.
    expect(absent.hooks.filter(name => name === 'session/event')).toHaveLength(2)
    expect(absent.hooks.filter(name => name === 'internal/service')).toHaveLength(1)
    expect(absent.services.has('learningIdentity')).toBe(false)
    expect(absent.services.has('learningSkillSink')).toBe(false)

    const present = fakeContext(new Map([['selfLearning', { version: 1 }]]))
    apply(present.ctx, config)
    expect([...present.provides].sort()).toEqual(['agentrySelfLearningApi', 'learningAgents', 'learningBackend', 'learningIdentity', 'learningNoteSink', 'learningReviewRead', 'learningSkillSink', 'learningStore'])
    expect(present.hooks).toEqual(absent.hooks)
    expect(present.hooks.filter(name => name === 'session/event')).toHaveLength(2)
    expect(present.hooks.filter(name => name === 'internal/service')).toHaveLength(1)
  })

  it('attaches the adapter when the plugin is provided after the API watcher', () => {
    const { ctx, services, hooks } = fakeContext()
    const installDepsFor = installDeps(new MemoryStore())
    const dispose = watchSelfLearningAdapter(ctx, {
      ownerFor: async () => undefined,
      ...noAgent,
      installDeps: () => installDepsFor.deps,
    })
    expect(services.has('learningIdentity')).toBe(false)
    expect(hooks).toEqual(['internal/service'])

    provideSelfLearningApiHost(ctx)
    const disposePlugin = ctx.provide('selfLearning', { version: 1 })
    expect([...services.keys()].sort()).toEqual(['agentrySelfLearningApi', 'learningAgents', 'learningBackend', 'learningIdentity', 'learningNoteSink', 'learningReviewRead', 'learningSkillSink', 'learningStore', 'selfLearning'])
    expect(hooks.filter(name => name === 'session/event')).toEqual([])

    disposePlugin()
    expect(services.has('learningIdentity')).toBe(false)
    expect(services.has('learningSkillSink')).toBe(false)
    expect(services.has('learningAgents')).toBe(false)
    expect(services.has('learningNoteSink')).toBe(false)
    expect(services.has('learningBackend')).toBe(false)
    dispose()
  })

  it('marker and watcher are no-ops in a minimal host with no service APIs', () => {
    const listeners: string[] = []
    const ctx = {
      on: (name: string) => { listeners.push(name); return () => {} },
    } as unknown as Context
    expect(provideSelfLearningApiHost(ctx)()).toBeUndefined()
    expect(watchSelfLearningAdapter(ctx, {
      ownerFor: async () => undefined,
      ...noAgent,
      installDeps: () => installDeps(new MemoryStore()).deps,
    })()).toBeUndefined()
    expect(listeners).toEqual([])
  })

  it('the adapter installer itself adds no listeners', () => {
    const { ctx, hooks, services } = fakeContext(new Map([['selfLearning', { version: 1 }]]))
    installSelfLearningAdapter(ctx, {
      ownerFor: async () => undefined,
      ...noAgent,
      installDeps: () => installDeps(new MemoryStore()).deps,
    })
    expect(hooks).toEqual([])
    expect([...services.keys()].sort()).toEqual(['learningAgents', 'learningBackend', 'learningIdentity', 'learningNoteSink', 'learningReviewRead', 'learningSkillSink', 'learningStore', 'selfLearning'])
  })
})
