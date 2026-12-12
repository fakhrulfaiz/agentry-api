/**
 * Curator on both storage backends: stale after 14 days, archived after 30, pinned and
 * scheduled skills never move, the first sighting only seeds the clock, usage is counted
 * once per load, and merges are proposals that archive their sources only when approved.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { OwnerId } from '../src/auth/authenticator.ts'
import { materializeAgent } from '../src/agent-records.ts'
import { archiveMergeSources, createSelfLearningAdapter } from '../src/self-learning-adapter.ts'
import { createFileLearningBackend } from '../src/self-learning/backend.ts'
import type { AgentLearningTarget, LearningBackend, LearningPrincipal, SkillProposal } from '../src/self-learning/contract.ts'
import { CURATOR_ARCHIVE_AFTER_DAYS, CURATOR_STALE_AFTER_DAYS, nearDuplicates, runCurator } from '../src/self-learning/curator.ts'
import { openLearningStore } from '../src/self-learning/store.ts'
import { stageSkill } from '../src/skills/install.ts'
import { packageFromEditor } from '../src/skills/package.ts'
import { MemoryStore } from './support/memory-store.ts'

const DAY = 86_400_000
const owner = 'owner_a' as OwnerId
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const provenance = { sessionId: 's', model: 'm', at: '2026-11-29T00:00:00Z', trigger: 'user' as const }
const body = '# Steps\n\n1. Read the notes.\n2. Do the thing.'

interface Fixture {
  backend: LearningBackend
  principal: LearningPrincipal
  agent: AgentLearningTarget | undefined
  review: boolean
  add(name: string): Promise<void>
  pin(name: string): Promise<void>
  /** Whether the skill can still be loaded by the agent. */
  loadable(name: string): Promise<boolean>
}

async function fileFixture(autoApprove = true): Promise<Fixture> {
  const review = !autoApprove
  const root = mkdtempSync(join(tmpdir(), 'curator-file-'))
  roots.push(root)
  const skillsDir = join(root, 'skills')
  const store = openLearningStore(join(root, 'memory'))
  const backend = createFileLearningBackend({ store, skillsDir, review })
  // Skills used by a test are written directly; only the proposal under test waits for review.
  const writer = createFileLearningBackend({ store, skillsDir, review: false })
  const principal: LearningPrincipal = { kind: 'profile', id: 'local' }
  const agent = { agentId: 'local', memory: false, autoApprove }
  return {
    backend, principal, agent, review,
    add: async (name) => { await writer.stage(principal, { name, description: `${name} skill`, body, provenance }, { ...agent, autoApprove: true }) },
    pin: async (name) => { await backend.setFlags(principal, agent, name, { pinned: true }) },
    loadable: async (name) => existsSync(join(skillsDir, name, 'SKILL.md')),
  }
}

async function agentryFixture(autoApprove = true): Promise<Fixture & { store: MemoryStore }> {
  const store = new MemoryStore()
  await store.ensureOwner(owner)
  await store.agents.create(owner, { ...materializeAgent({ model: 'm' }), id: 'agent_1' })
  const root = mkdtempSync(join(tmpdir(), 'curator-agentry-'))
  roots.push(root)
  const deps = { store, root, reserved: () => new Set<string>(), invalidate: vi.fn() }
  const adapter = createSelfLearningAdapter({ get: () => undefined } as unknown as Context, { ownerFor: async () => owner, learningFor: async () => undefined, installDeps: () => deps })
  const principal: LearningPrincipal = { kind: 'owner', id: owner }
  const agent = { agentId: 'agent_1', memory: false, autoApprove }
  const row = async (name: string) => (await store.skills.list(owner, { scope: 'agent', agentId: 'agent_1' })).find(skill => skill.name === name)!
  return {
    store, backend: adapter.backend, principal, agent, review: !autoApprove,
    add: async (name) => { await stageSkill(deps, owner, packageFromEditor({ name, description: `${name} skill`, body }, new Set()), { scope: 'agent', agentId: 'agent_1' }, 'chat', null, 'active') },
    pin: async (name) => { await store.skills.update((await row(name)).id, owner, { pinned: true }) },
    loadable: async (name) => (await row(name)).lifecycle !== 'archived',
  }
}

describe.each([['files', fileFixture], ['agentry', agentryFixture]] as const)('curator (%s)', (_name, make) => {
  it('the first sighting seeds the clock and does nothing; later passes wait a week', async () => {
    const f = await make()
    await f.add('old-skill')
    const t0 = new Date()
    const first = await runCurator({ backend: f.backend, principal: f.principal, agent: f.agent, now: new Date(t0.getTime() + 60 * DAY) })
    expect(first).toMatchObject({ ran: false, deferred: true })
    expect(await f.loadable('old-skill')).toBe(true)
    const early = await runCurator({ backend: f.backend, principal: f.principal, agent: f.agent, now: new Date(t0.getTime() + 62 * DAY) })
    expect(early.ran).toBe(false)
  })

  it('marks skills stale after 14 days and archives after 30; pinned, recent, scheduled and young never-used ones stay', async () => {
    const f = await make()
    for (const name of ['idle-skill', 'pinned-skill', 'used-skill', 'scheduled-skill']) await f.add(name)
    await f.pin('pinned-skill')
    const t0 = new Date()
    const run = (days: number, protectedNames?: Set<string>) => runCurator({ backend: f.backend, principal: f.principal, agent: f.agent, now: new Date(t0.getTime() + days * DAY), protectedNames })
    await run(0) // seed
    await f.backend.recordUsage(f.principal, { name: 'used-skill', at: new Date(t0.getTime() + 10 * DAY).toISOString() })

    expect((await run(8)).ran).toBe(true) // a week later: nothing is old enough yet
    expect((await f.backend.listLearned(f.principal, f.agent)).every(skill => skill.lifecycle === 'active')).toBe(true)

    const stale = await run(CURATOR_STALE_AFTER_DAYS + 2, new Set(['scheduled-skill']))
    expect(stale.stale.sort()).toEqual(['idle-skill'])
    const archived = await run(CURATOR_ARCHIVE_AFTER_DAYS + 3, new Set(['scheduled-skill']))
    expect(archived.archived).toEqual(['idle-skill'])
    expect(archived.stale).toEqual(['used-skill'])
    expect(await f.loadable('idle-skill')).toBe(false)
    for (const name of ['pinned-skill', 'used-skill', 'scheduled-skill']) expect(await f.loadable(name)).toBe(true)
  })

  it('restores an archived skill and a load wakes a stale one', async () => {
    const f = await make()
    await f.add('forgotten')
    await f.add('sleepy')
    const t0 = new Date(Math.floor(Date.now() / 1000) * 1000)
    await f.backend.setLifecycle(f.principal, f.agent, 'forgotten', 'archived', t0)
    await f.backend.setLifecycle(f.principal, f.agent, 'sleepy', 'stale', t0)
    expect(await f.loadable('forgotten')).toBe(false)
    expect(await f.backend.setLifecycle(f.principal, f.agent, 'forgotten', 'active', t0)).toBe(true)
    expect(await f.loadable('forgotten')).toBe(true)
    expect((await f.backend.listLearned(f.principal, f.agent)).find(skill => skill.name === 'forgotten')).toMatchObject({ lifecycle: 'active', lastUsedAt: t0.toISOString() })
    expect(await f.backend.setLifecycle(f.principal, f.agent, 'missing', 'active', t0)).toBe(false)
  })

  it('merge proposals archive their sources only when approved, never a pinned one; consolidate is off unless a function is given', async () => {
    const f = await make(false)
    await f.add('deploy-staging')
    await f.add('deploy-staging-docker')
    await f.add('keep-me')
    await f.pin('keep-me')
    const merge: SkillProposal = {
      name: 'deploy-to-staging', description: 'Deploy to staging', body,
      merge: { archives: ['deploy-staging', 'deploy-staging-docker', 'keep-me'], reason: 'near duplicates' }, provenance,
    }
    const t0 = new Date()
    const run = (days: number, consolidate?: () => Promise<SkillProposal[]>) => runCurator({ backend: f.backend, principal: f.principal, agent: f.agent, now: new Date(t0.getTime() + days * DAY), consolidate })
    await run(0)
    expect((await run(8)).proposals).toBe(0) // no consolidate function: no model pass

    const made = await run(16, async () => [merge])
    expect(made.proposals).toBe(1)
    expect(await f.loadable('deploy-staging')).toBe(true) // reviewed first
    if (f.backend.mode === 'file') {
      expect(await f.backend.approvePending?.(f.principal, 'skill:deploy-to-staging')).toBe(true)
    } else {
      const store = (f as unknown as { store: MemoryStore }).store
      const created = (await store.skills.list(owner, { scope: 'agent', agentId: 'agent_1' })).find(skill => skill.name === 'deploy-to-staging')!
      expect(created).toMatchObject({ status: 'pending_review', merge_sources: ['deploy-staging', 'deploy-staging-docker', 'keep-me'] })
      await archiveMergeSources(store, owner, 'agent_1', created.merge_sources!, new Date())
    }
    expect(await f.loadable('deploy-staging')).toBe(false)
    expect(await f.loadable('deploy-staging-docker')).toBe(false)
    expect(await f.loadable('keep-me')).toBe(true)
    expect((await f.backend.getCurator(f.principal, f.agent)).proposals).toBe(1)
  })
})

describe('file backend usage counting', () => {
  it('counts a load once however many turns report it, and only for learned skills', async () => {
    const f = await fileFixture()
    await f.add('counted')
    const at = new Date().toISOString()
    const count = async () => (await f.backend.listLearned(f.principal, f.agent)).find(skill => skill.name === 'counted')!.usedCount
    await f.backend.recordUsage(f.principal, { name: 'counted', at, sessionId: 's1', loads: 1 })
    await f.backend.recordUsage(f.principal, { name: 'counted', at, sessionId: 's1', loads: 1 })
    expect(await count()).toBe(1)
    await f.backend.recordUsage(f.principal, { name: 'counted', at, sessionId: 's1', loads: 2 })
    await f.backend.recordUsage(f.principal, { name: 'counted', at, sessionId: 's2', loads: 1 })
    expect(await count()).toBe(3)
    await f.backend.recordUsage(f.principal, { name: 'someone-elses-skill', at, sessionId: 's1', loads: 1 })
    expect((await f.backend.listLearned(f.principal, f.agent)).map(skill => skill.name)).toEqual(['counted'])
  })
})

describe('near-duplicate grouping', () => {
  it('groups skills about the same task and leaves pinned and unrelated ones', () => {
    const skill = (name: string, description: string, pinned = false) => ({ name, description, status: 'active' as const, usedCount: 0, pinned, lifecycle: 'active' as const, createdAt: '2026-11-01T00:00:00Z' })
    const groups = nearDuplicates([
      skill('deploy-staging', 'Deploy the app to the staging server'),
      skill('deploy-staging-docker', 'Deploy the app to the staging server with docker'),
      skill('plan-garden', 'Plan a vegetable garden'),
      skill('deploy-staging-pinned', 'Deploy the app to the staging server', true),
    ])
    expect(groups.map(group => group.map(item => item.name))).toEqual([['deploy-staging', 'deploy-staging-docker']])
  })
})
