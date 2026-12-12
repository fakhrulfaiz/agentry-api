import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { LearningPrincipal, SkillProposal } from '../src/self-learning/contract.ts'
import { openLearningStore, principalRoot, type LearningStore } from '../src/self-learning/store.ts'

const alice: LearningPrincipal = { kind: 'owner', id: 'alice@example.com' }
const bob: LearningPrincipal = { kind: 'owner', id: 'bob@example.com' }

const skillProposal = (name: string): SkillProposal => ({
  name,
  description: `the ${name} workflow`,
  body: `# ${name}\n\nDo the thing carefully.`,
  provenance: { sessionId: 'sess_1', model: 'small', at: '2026-11-29T00:00:00.000Z', trigger: 'user' },
})

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'self-learning-store-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('openLearningStore', () => {
  it('initializes the Hermes-shaped layout in a principal root', async () => {
    const store = openLearningStore(root)
    await store.getCounters(alice)

    const dir = principalRoot(root, alice)
    expect(relative(root, dir)).toBe(join('owner', createHash('sha256').update(alice.id).digest('hex')))
    expect((await readdir(dir)).sort()).toEqual([
      'MEMORY.md', 'USER.md', 'audit.jsonl', 'counters.json', 'proposals', 'reviews.jsonl', 'skills', 'usage.json',
    ])
    expect(await readFile(join(dir, 'USER.md'), 'utf8')).toBe('')
    expect(await readFile(join(dir, 'MEMORY.md'), 'utf8')).toBe('')
    expect(await readFile(join(dir, 'audit.jsonl'), 'utf8')).toBe('')
    expect(JSON.parse(await readFile(join(dir, 'usage.json'), 'utf8'))).toEqual([])
    expect(JSON.parse(await readFile(join(dir, 'counters.json'), 'utf8'))).toMatchObject({ userTurns: 0, toolIterations: 0 })
  })

  it('hashes principal ids and rejects reserved, empty and traversal ids before building a path', async () => {
    const store = openLearningStore(root)
    for (const id of ['', '   ', 'null', 'NULL', 'global', 'Global', '../etc', 'a/b', '..', '.', 'a\\b', 'x\0y']) {
      const principal: LearningPrincipal = { kind: 'owner', id }
      expect(() => principalRoot(root, principal)).toThrow(/invalid principal/)
      await expect(store.getCounters(principal)).rejects.toThrow(/invalid principal/)
    }
    expect(() => principalRoot(root, { kind: 'admin', id: 'alice' } as never)).toThrow(/invalid principal/)

    await store.getCounters(alice)
    expect(await readdir(root)).toEqual(['owner'])
    expect(await readdir(join(root, 'owner'))).toEqual([createHash('sha256').update(alice.id).digest('hex')])
    expect(await stat(join(root, 'etc')).then(() => true, () => false)).toBe(false)
  })

  it('keeps proposals and counters of one principal invisible to another', async () => {
    const store = openLearningStore(root)
    const row = await store.insertProposal(alice, skillProposal('alice-skill'))
    await store.bumpCounters(alice, { userTurns: 3 })

    expect(await store.getProposal(row.id, bob)).toBeUndefined()
    expect(await store.listProposals(bob)).toEqual([])
    expect((await store.getCounters(bob)).userTurns).toBe(0)
    expect(await readdir(join(principalRoot(root, bob), 'proposals'))).toEqual([])
    expect(await readdir(join(principalRoot(root, alice), 'proposals'))).toEqual([`${row.id}.json`])
  })

  it('persists counters across store instances and survives concurrent writes with valid JSON', async () => {
    const first = openLearningStore(root)
    await first.bumpCounters(alice, { userTurns: 4, toolIterations: 6, lastReviewAt: '2026-11-29T00:00:00.000Z' })

    const second = openLearningStore(root)
    expect(await second.getCounters(alice)).toMatchObject({
      userTurns: 4,
      toolIterations: 6,
      lastReviewAt: '2026-11-29T00:00:00.000Z',
    })

    await Promise.all([
      first.bumpCounters(alice, { userTurns: 1 }),
      second.bumpCounters(alice, { toolIterations: 1 }),
      first.recordUsage(alice, { name: 'alice-skill', at: '2026-11-29T00:01:00.000Z' }),
      second.appendAudit(alice, { action: 'turn', at: '2026-11-29T00:01:00.000Z' }),
    ])
    // Each store instance serializes its own writes; both results stay valid JSON.
    const counters = JSON.parse(await readFile(join(principalRoot(root, alice), 'counters.json'), 'utf8')) as {
      userTurns: number
      toolIterations: number
    }
    expect(counters.userTurns).toBeGreaterThanOrEqual(4)
    expect(counters.userTurns).toBeLessThanOrEqual(5)
    expect(counters.toolIterations).toBeGreaterThanOrEqual(6)
    expect(counters.toolIterations).toBeLessThanOrEqual(7)

    // Writes serialized inside one store instance do neither lose an increment.
    await Promise.all([
      first.bumpCounters(bob, { userTurns: 1 }),
      first.bumpCounters(bob, { toolIterations: 1 }),
    ])
    expect(await first.getCounters(bob)).toMatchObject({ userTurns: 1, toolIterations: 1 })
  })

  it('only appends audit rows and filters proposals by status', async () => {
    const store = openLearningStore(root)
    const pending = await store.insertProposal(alice, skillProposal('one-skill'))
    const rejected = await store.insertProposal(alice, skillProposal('two-skill'), { id: 'two-skill-row' })
    await store.updateProposalStatus(rejected.id, alice, 'rejected')

    expect((await store.listProposals(alice, 'pending')).map(p => p.id)).toEqual([pending.id])
    expect((await store.listProposals(alice, 'rejected')).map(p => p.id)).toEqual([rejected.id])
    expect((await store.listProposals(alice)).map(p => p.id).sort()).toEqual([pending.id, rejected.id].sort())
    expect((await store.getProposal('two-skill-row', alice))?.status).toBe('rejected')
    expect(await store.updateProposalStatus('missing', alice, 'approved')).toBeUndefined()

    await store.appendAudit(alice, { action: 'propose', at: '2026-11-29T00:00:00.000Z', proposalId: pending.id })
    await store.appendAudit(alice, { action: 'reject', at: '2026-11-29T00:01:00.000Z', proposalId: rejected.id })
    const lines = (await readFile(join(principalRoot(root, alice), 'audit.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { action: string })
    expect(lines.map(line => line.action)).toEqual(['propose', 'reject'])
  })

  it('rejects ids that try to escape the proposals directory', async () => {
    const store = openLearningStore(root)
    await expect(store.getProposal('../counters', alice)).rejects.toThrow(/invalid proposal id/)
    await expect(store.insertProposal(alice, skillProposal('ok-skill'), { id: '../escape' })).rejects.toThrow(/invalid proposal id/)
  })

  it('round-trips memory and usage inside the principal root', async () => {
    const store = openLearningStore(root)
    await store.putMemory(alice, { user: 'always be concise', agent: 'sandbox mounts /workspace' })
    expect(await store.getMemory(alice)).toMatchObject({ user: 'always be concise', agent: 'sandbox mounts /workspace' })
    expect(await store.getMemory(bob)).toMatchObject({ user: '', agent: '' })

    await store.recordUsage(alice, { name: 'alice-skill', at: '2026-11-29T00:00:00.000Z', success: true })
    const usage = JSON.parse(await readFile(join(principalRoot(root, alice), 'usage.json'), 'utf8')) as unknown[]
    expect(usage).toHaveLength(1)
    expect(usage[0]).toMatchObject({ name: 'alice-skill', success: true })
  })

  it('writes a pending SKILL.md under skills/<name> with frontmatter and body', async () => {
    const store = openLearningStore(root)
    const result = await store.writePendingSkill(alice, skillProposal('draft-skill'), 'draft-row')

    expect(result.id).toBe('draft-row')
    expect(relative(principalRoot(root, alice), result.location)).toBe(join('skills', 'draft-skill', 'SKILL.md'))
    const text = await readFile(result.location, 'utf8')
    expect(text).toContain('name: draft-skill')
    expect(text).toContain('description: the draft-skill workflow')
    expect(text).toContain('# draft-skill')
    expect(await readdir(join(principalRoot(root, alice), 'skills'))).toEqual(['draft-skill'])
    await expect(store.writePendingSkill(alice, skillProposal('../escape'))).rejects.toThrow(/invalid skill name/)
  })

  it('names the file when JSON parsing fails', async () => {
    const store = openLearningStore(root)
    await store.getCounters(alice)
    const file = join(principalRoot(root, alice), 'counters.json')
    await writeFile(file, '{not json')

    let caught: unknown
    try {
      await store.getCounters(alice)
    } catch (error: unknown) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toContain(file)
  })

  it('rejects non-string review timestamps at the persistence boundary', async () => {
    const store = openLearningStore(root)
    const before = await store.getCounters(alice)
    for (const field of ['lastReviewAt', 'reviewWindowStart'] as const) {
      await expect(store.bumpCounters(alice, { [field]: 42 } as never)).rejects.toThrow(
        `self-learning: counters.${field} must be a string or null`,
      )
    }
    expect(await store.getCounters(alice)).toEqual(before)
  })

  it('names the memory file when reading it fails', async () => {
    const store = openLearningStore(root)
    await store.getMemory(alice)
    const file = join(principalRoot(root, alice), 'MEMORY.md')
    // A directory at the file path survives `ensurePrincipal` (EEXIST) but cannot be read as text.
    await rm(file)
    await mkdir(file)

    let caught: unknown
    try {
      await store.getMemory(alice)
    } catch (error: unknown) {
      caught = error
    }
    expect((caught as Error).message).toContain('self-learning: cannot read')
    expect((caught as Error).message).toContain(file)
  })

  it('opens a store for an enabled plugin and none for a disabled one', async () => {
    const mod = await import('../src/self-learning.ts')

    const fakeContext = () => {
      const services = new Map<string, unknown>()
      return {
        ctx: {
          get: (name: string) => services.get(name),
          provide: (name: string, value: unknown) => {
            services.set(name, value)
            return () => { services.delete(name) }
          },
          on: () => () => {},
        },
      }
    }

    const enabled = fakeContext()
    const dir = join(root, 'enabled-memory')
    await mod.apply(enabled.ctx as never, { enabled: true, memoryDir: dir } as never)
    const service = enabled.ctx.get('selfLearning') as { store?: LearningStore }
    expect(service.store).toBeDefined()
    await service.store!.getCounters(alice)
    expect(await stat(dir).then(() => true, () => false)).toBe(true)

    const disabled = fakeContext()
    const unused = join(root, 'unused-memory')
    await mod.apply(disabled.ctx as never, { enabled: false, memoryDir: unused } as never)
    expect((disabled.ctx.get('selfLearning') as { store?: LearningStore }).store).toBeUndefined()
    expect(await stat(unused).then(() => true, () => false)).toBe(false)
  })
})
