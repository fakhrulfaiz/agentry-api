/**
 * API-present integration gate: the native plugin and the additive adapter
 * together turn one completed, authenticated turn into a pending_review skill
 * row in the API catalog, with no cross-owner access and no activation path.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import type { OwnerId } from '../src/auth/authenticator.ts'
import type { InstallDeps } from '../src/skills/install.ts'
import { activateSkill, deleteSkill } from '../src/skills/install.ts'
import type { LearningPrincipal, SkillProposal } from '../src/self-learning/contract.ts'
import { installSelfLearningAdapter } from '../src/self-learning-adapter.ts'
import plugin from '../src/self-learning.ts'
import { logEvent } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const ownerA = 'owner_a' as OwnerId
const ownerB = 'owner_b' as OwnerId

const ANSWER = JSON.stringify({
  kind: 'skill',
  skill: {
    name: 'release-checklist',
    description: 'Prepare a release checklist from project notes',
    body: '# Release checklist\n\nRead the notes and list the steps.',
  },
})

type Listener = (session: unknown, event: SessionEvent) => void

function apiContext(): {
  ctx: Context
  services: Map<string, unknown>
  hooks: string[]
  emits: (session: unknown, event: SessionEvent) => void
} {
  const services = new Map<string, unknown>()
  const listeners = new Map<string, Listener[]>()
  const hooks: string[] = []
  const ctx = {
    reflect: {
      _getImpl: (name: string) => services.has(name) ? { name, value: services.get(name) } : undefined,
    },
    get: (name: string, strict?: boolean) => {
      const value = services.get(name)
      if (value === undefined && strict === true) throw new Error(`cannot get property "${name}" without inject`)
      return value
    },
    provide: (name: string, value: unknown) => {
      services.set(name, value)
      return () => { services.delete(name) }
    },
    on: (name: string, listener: Listener) => {
      hooks.push(name)
      const current = listeners.get(name) ?? []
      current.push(listener)
      listeners.set(name, current)
      return () => { listeners.set(name, current.filter(item => item !== listener)) }
    },
    effect: (fn: () => unknown) => fn(),
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
  }
  return {
    ctx: ctx as unknown as Context,
    services,
    hooks,
    emits: (session, event) => {
      for (const listener of [...(listeners.get('session/event') ?? [])]) listener(session, event)
    },
  }
}

function reviewLlm() {
  async function* stream() {
    yield { type: 'text-delta', text: ANSWER }
  }
  return { stream: vi.fn(stream) }
}

function turnSession(id: string): unknown {
  return {
    id,
    header: { origin: 'user' },
    deriveMessages: () => [
      { role: 'user', content: [{ type: 'text', text: 'Prepare a release checklist' }], source: { kind: 'user' } },
      { role: 'assistant', content: [{ type: 'text', text: 'Done' }], source: { kind: 'model', provider: 'test', model: 'test/model' } },
    ],
  }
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

function installDeps(store: MemoryStore, root: string): InstallDeps {
  return { store, root, reserved: () => new Set(['builtin']), invalidate: vi.fn() }
}

async function settle(): Promise<void> {
  await new Promise<void>(resolvePromise => setTimeout(resolvePromise, 20))
  for (let index = 0; index < 4; index += 1) await new Promise<void>(resolvePromise => setImmediate(resolvePromise))
}

describe('self-learning with the API present', () => {
  it('stages one pending_review row for the session owner and isolates it from the other owner', async () => {
    const root = mkdtempSync(join(tmpdir(), 'self-learning-api-present-'))
    try {
      const store = new MemoryStore()
      await addSession(store, 'sess_a', ownerA)
      await addSession(store, 'sess_b', ownerB)
      const host = apiContext()
      const llm = reviewLlm()
      host.services.set('llm', llm)

      const disposePlugin = plugin.apply(host.ctx, {
        enabled: true,
        memoryDir: root,
        profileId: 'api-profile',
        cadence: { turns: 1, toolIterations: 1000 },
      })
      const deps = installDeps(store, root)
      const disposeAdapter = installSelfLearningAdapter(host.ctx, {
        ownerFor: async id => (await store.sessions.get(id, 'any'))?.ownerId,
        installDeps: () => deps,
      })
      expect([...host.services.keys()].sort()).toEqual(['learningIdentity', 'learningSkillSink', 'llm', 'selfLearning'])

      const session = turnSession('sess_a')
      host.emits(session, logEvent('turn/start', { turn: 1 }, 1))
      host.emits(session, logEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))

      await vi.waitFor(() => {
        expect(llm.stream).toHaveBeenCalledTimes(1)
        expect(host.services.has('learningSkillSink')).toBe(true)
      }, { timeout: 5000 })
      await settle()

      const rowsA = await store.skills.list(ownerA)
      expect(rowsA).toEqual([expect.objectContaining({
        owner: ownerA,
        scope: 'library',
        agent_id: null,
        name: 'release-checklist',
        source: 'chat',
        origin: null,
        status: 'pending_review',
      })])
      expect(await store.skills.list(ownerA, { status: 'active' })).toEqual([])
      expect(await store.skills.list(ownerB)).toEqual([])
      const staged = rowsA[0]!
      expect(host.services.get('learningSkillSink')).toBeDefined()

      // A second, independent proposal belongs to owner B; owner A has no read,
      // activate or reject path to it.
      const proposalB: SkillProposal = {
        name: 'b-only-checklist',
        description: 'Owner B private proposal',
        body: 'Owner B only.',
        provenance: { sessionId: 'sess_b', model: 'test-model', at: '2026-11-29T00:00:00Z', trigger: 'user' },
      }
      const stagedB = await (host.services.get('learningSkillSink') as { stage(principal: LearningPrincipal, proposal: SkillProposal): Promise<{ id: string }> })
        .stage({ kind: 'owner', id: ownerB }, proposalB)
      const rowB = await store.skills.get(stagedB.id, ownerB)

      expect(rowB).toMatchObject({ owner: ownerB, status: 'pending_review', name: proposalB.name })
      await expect(store.skills.get(stagedB.id, ownerA)).resolves.toBeUndefined()
      await expect(activateSkill(deps, ownerA, stagedB.id)).resolves.toBeUndefined()
      await expect(deleteSkill(deps, ownerA, stagedB.id)).resolves.toBe(false)
      expect(await store.skills.get(stagedB.id, ownerB)).toEqual(rowB)
      expect(await store.skills.list(ownerA, { status: 'active' })).toEqual([])
      expect(await store.skills.list(ownerB, { status: 'active' })).toEqual([])
      expect(await store.skills.get(staged.id, ownerA)).toEqual(staged)

      disposeAdapter()
      disposePlugin()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('leaves the API healthy after the plugin is removed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'self-learning-api-remove-'))
    try {
      const store = new MemoryStore()
      await addSession(store, 'sess_a', ownerA)
      const host = apiContext()
      const apiListener = vi.fn()
      host.ctx.on('session/event', apiListener)
      const llm = reviewLlm()
      host.services.set('llm', llm)

      const disposePlugin = plugin.apply(host.ctx, {
        enabled: true,
        memoryDir: root,
        cadence: { turns: 1, toolIterations: 1000 },
      })
      const deps = installDeps(store, root)
      const disposeAdapter = installSelfLearningAdapter(host.ctx, {
        ownerFor: async id => (await store.sessions.get(id, 'any'))?.ownerId,
        installDeps: () => deps,
      })

      const session = turnSession('sess_a')
      host.emits(session, logEvent('turn/start', { turn: 1 }, 1))
      host.emits(session, logEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))
      await vi.waitFor(async () => expect(await store.skills.list(ownerA)).toHaveLength(1), { timeout: 5000 })

      const before = await store.skills.list(ownerA)
      disposeAdapter()
      disposePlugin()
      expect(host.services.has('selfLearning')).toBe(false)
      expect(host.services.has('learningIdentity')).toBe(false)
      expect(host.services.has('learningSkillSink')).toBe(false)
      expect(host.hooks.filter(name => name === 'session/event')).toHaveLength(2)
      host.emits(turnSession('sess_a'), logEvent('turn/end', { turn: 2, reason: { kind: 'completed' } }, 3))
      await settle()
      expect(apiListener).toHaveBeenCalledTimes(3)
      expect(llm.stream).toHaveBeenCalledTimes(1)
      expect(await store.skills.list(ownerA)).toEqual(before)
      expect(await store.skills.list(ownerA, { status: 'active' })).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

/** Real Cordis fibers defer their callback by a microtask, so boot order matters. */
describe('self-learning dual-plugin boot order', () => {
  const config = { enabled: false }

  function apiPlugin(ctx: Context, root: string, store: MemoryStore): () => void {
    return installSelfLearningAdapter(ctx, {
      ownerFor: async () => undefined,
      installDeps: () => installDeps(store, root),
    })
  }

  it('installs both adapter services when the self-learning plugin is already active', async () => {
    const root = mkdtempSync(join(tmpdir(), 'self-learning-boot-first-'))
    try {
      const ctx = new Context()
      await ctx.plugin(plugin as never, { ...config, memoryDir: root } as never)
      await ctx.plugin((host: Context) => apiPlugin(host, root, new MemoryStore()) as never)
      expect(ctx.reflect._getImpl('selfLearning', false)).toBeDefined()
      expect(ctx.reflect._getImpl('learningIdentity', false)).toBeDefined()
      expect(ctx.reflect._getImpl('learningSkillSink', false)).toBeDefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('does not install the adapter when the API fiber starts first (documented limitation)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'self-learning-boot-second-'))
    try {
      const ctx = new Context()
      await ctx.plugin((host: Context) => apiPlugin(host, root, new MemoryStore()) as never)
      await ctx.plugin(plugin as never, { ...config, memoryDir: root } as never)
      expect(ctx.reflect._getImpl('selfLearning', false)).toBeDefined()
      expect(ctx.reflect._getImpl('learningIdentity', false)).toBeUndefined()
      expect(ctx.reflect._getImpl('learningSkillSink', false)).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
