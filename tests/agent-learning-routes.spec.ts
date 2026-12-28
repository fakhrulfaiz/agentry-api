/**
 * `/v1/agents/learning` and `/v1/agents/{id}/learning...`: settings on the agent, the review
 * lists, notes, learned skills, forgetting, limits, and owner isolation (404, never 403).
 */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId, type Authenticator, type OwnerId } from '../src/auth/authenticator.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { skillDir } from '../src/skills/disk.ts'
import { stageSkill } from '../src/skills/install.ts'
import { packageFromEditor } from '../src/skills/package.ts'
import type { AgentNoteRow, SkillRow } from '../src/store/store.ts'
import { fakeLlm } from './support/fake-model.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'
import { SpecValidator } from './support/openapi.ts'

const environments = createLocalProvider(join(tmpdir(), 'agentry-learning-spec'))
const servers: Server[] = []
const roots: string[] = []
const spec = new SpecValidator()

const ownerHeader: Authenticator = {
  authenticate: req => Promise.resolve({
    ok: true as const,
    principal: { owner: ownerId(String(req.headers['x-owner'] ?? 'alice')), roles: new Set(['agentry-user' as const]) },
  }),
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => { resolve() })
  })))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function start(available = true, learningStart?: (owner: OwnerId, agentId: string, prompt: string) => Promise<string>) {
  const root = mkdtempSync(join(tmpdir(), 'agentry-learning-skills-'))
  roots.push(root)
  const ctx = { llm: fakeLlm(), agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) }, logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } } as unknown as Context
  const store = new MemoryStore()
  const api = new AgentsGateway(ctx, ownerHeader, '/v1', store, new SessionRegistry(), { ...testGatewayOptions(environments, new FakeSessionQuery()), skillsRoot: root, learningAvailable: () => available, ...(learningStart === undefined ? {} : { learningStart }) })
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  const call = async (owner: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${origin}/v1${path}`, {
      method,
      headers: { 'x-owner': owner, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: res.status, body: await res.json() as any }
  }
  const stage = (owner: string, agentId: string, name: string, status: 'pending_review' | 'active' = 'pending_review', body = 'Do the thing.') =>
    stageSkill(api.installDeps(), ownerId(owner), packageFromEditor({ name, description: `${name} skill`, body }, new Set()), { scope: 'agent', agentId }, 'chat', null, status)
  return { call, store, root, api, stage }
}

async function agentFor(call: Awaited<ReturnType<typeof start>>['call'], owner: string, learning?: unknown) {
  const res = await call(owner, 'POST', '/agents', { model: 'm', name: 'Helper', description: 'Helps out', ...(learning === undefined ? {} : { learning }) })
  expect(res.status).toBe(200)
  return res.body as { id: string; learning_pending: number }
}

const addNote = async (store: MemoryStore, owner: string, agentId: string, n: number, extra: Partial<AgentNoteRow> = {}) => {
  const row: AgentNoteRow = { id: `note_${String(n).padStart(32, '0')}`, owner: ownerId(owner), agent_id: agentId, kind: 'user', content: `note ${String(n)}`, status: 'pending_review', source_session_id: 'sess_1', replaces: null, created_at: 1_000 + n, updated_at: 1_000 + n, ...extra }
  await store.agentNotes.insert(row)
  return row
}

describe('agent.learning setting', () => {
  it('is stored with every key present, omitted means off, null turns it off', async () => {
    const { call } = await start()
    const plain = await agentFor(call, 'alice')
    expect((await call('alice', 'GET', `/agents/${plain.id}`)).body).not.toHaveProperty('learning')
    const on = await agentFor(call, 'alice', { enabled: true })
    expect((await call('alice', 'GET', `/agents/${on.id}`)).body.learning).toEqual({ enabled: true, memory: false, auto_approve: false })
    expect(on.learning_pending).toBe(0)
    const changed = await call('alice', 'POST', `/agents/${on.id}`, { learning: { enabled: true, memory: true, auto_approve: true } })
    expect(changed.body.learning).toEqual({ enabled: true, memory: true, auto_approve: true })
    expect(changed.body.learning_pending).toBe(0)
    const cleared = await call('alice', 'POST', `/agents/${on.id}`, { learning: null })
    expect(cleared.body.learning).toEqual({ enabled: false, memory: false, auto_approve: false })
  })

  it('rejects settings that are not booleans or are unknown', async () => {
    const { call } = await start()
    expect((await call('alice', 'POST', '/agents', { model: 'm', description: 'd', learning: { enabled: 'yes' } })).status).toBe(400)
    expect((await call('alice', 'POST', '/agents', { model: 'm', description: 'd', learning: { enabled: true, sparkle: true } })).status).toBe(400)
    expect((await call('alice', 'POST', '/agents', { model: 'm', description: 'd', learning: [] })).status).toBe(400)
  })

  it('shows learning_pending on get and list: pending notes plus pending learned skills', async () => {
    const { call, store, stage } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    await addNote(store, 'alice', agent.id, 1)
    await addNote(store, 'alice', agent.id, 2, { status: 'active' })
    await stage('alice', agent.id, 'release-notes')
    await stage('alice', agent.id, 'already-active', 'active')
    expect((await call('alice', 'GET', `/agents/${agent.id}`)).body.learning_pending).toBe(2)
    const listed = (await call('alice', 'GET', '/agents')).body.data.find((a: { id: string }) => a.id === agent.id)
    expect(listed.learning_pending).toBe(2)
    expect((await call('bob', 'GET', '/agents')).body.data.every((a: { learning_pending?: number }) => (a.learning_pending ?? 0) === 0)).toBe(true)
  })
})

describe('GET /agents/learning', () => {
  it('says whether the plugin is available', async () => {
    expect((await (await start(true)).call('alice', 'GET', '/agents/learning')).body).toEqual({ available: true })
    expect((await (await start(false)).call('alice', 'GET', '/agents/learning')).body).toEqual({ available: false })
  })
})

describe('GET /agents/{id}/learning', () => {
  it('lists settings, notes newest first and agent learned skills with their body', async () => {
    const { call, store, stage } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true, memory: true })
    await addNote(store, 'alice', agent.id, 1)
    await addNote(store, 'alice', agent.id, 2, { status: 'active', kind: 'work' })
    const row = await stage('alice', agent.id, 'release-notes', 'pending_review', 'Step one.\nStep two.')
    const res = await call('alice', 'GET', `/agents/${agent.id}/learning`)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ object: 'agent.learning', agent_id: agent.id, settings: { enabled: true, memory: true, auto_approve: false }, note_limits: { user: 1375, work: 2200 } })
    expect(res.body.notes.map((n: { content: string }) => n.content)).toEqual(['note 2', 'note 1'])
    expect(res.body.notes[0]).toEqual({ id: `note_${'2'.padStart(32, '0')}`, kind: 'work', content: 'note 2', status: 'active', source_session_id: 'sess_1', replaces: null, created_at: 1_002, updated_at: 1_002 })
    expect(res.body.skills).toEqual([{ id: row.id, name: 'release-notes', description: 'release-notes skill', body: 'Step one.\nStep two.', status: 'pending_review', source_session_id: null, used_count: 0, locked: false, pinned: false, lifecycle: 'active', last_used_at: null, created_at: row.created_at, updated_at: row.updated_at }])
    expect(spec.response('get', '/v1/agents/{agent_id}/learning', 200, res.body)).toEqual([])
  })

  it('leaves out other agents\' skills, library skills and skills that did not come from a chat', async () => {
    const { call, api } = await start()
    const one = await agentFor(call, 'alice', { enabled: true })
    const two = await agentFor(call, 'alice', { enabled: true })
    await stageSkill(api.installDeps(), ownerId('alice'), packageFromEditor({ name: 'by-hand', description: 'd', body: 'b' }, new Set()), { scope: 'agent', agentId: one.id }, 'editor')
    await stageSkill(api.installDeps(), ownerId('alice'), packageFromEditor({ name: 'other-agent', description: 'd', body: 'b' }, new Set()), { scope: 'agent', agentId: two.id }, 'chat')
    await stageSkill(api.installDeps(), ownerId('alice'), packageFromEditor({ name: 'in-library', description: 'd', body: 'b' }, new Set()), { scope: 'library' }, 'chat')
    expect((await call('alice', 'GET', `/agents/${one.id}/learning`)).body.skills).toEqual([])
  })

  it('answers 404 for an unknown agent, a built-in agent and another owner\'s agent', async () => {
    const { call } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    expect((await call('alice', 'GET', '/agents/agent_nope/learning')).status).toBe(404)
    expect((await call('alice', 'GET', '/agents/agentry/learning')).status).toBe(404)
    expect((await call('bob', 'GET', `/agents/${agent.id}/learning`)).status).toBe(404)
  })
})

describe('notes', () => {
  it('creates an active note, approves and edits a pending one, and deletes', async () => {
    const { call, store } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true, memory: true })
    const made = await call('alice', 'POST', `/agents/${agent.id}/learning/notes`, { kind: 'work', content: '  Uses pnpm.  ' })
    expect(made.status).toBe(201)
    expect(made.body).toMatchObject({ kind: 'work', content: 'Uses pnpm.', status: 'active', source_session_id: null })
    expect(made.body.id).toMatch(/^note_[0-9a-f]{32}$/u)
    expect(spec.response('post', '/v1/agents/{agent_id}/learning/notes', 201, made.body)).toEqual([])

    const pending = await addNote(store, 'alice', agent.id, 7)
    const approved = await call('alice', 'PATCH', `/agents/${agent.id}/learning/notes/${pending.id}`, { status: 'active', content: 'Prefers short answers.' })
    expect(approved.status).toBe(200)
    expect(approved.body).toMatchObject({ id: pending.id, status: 'active', content: 'Prefers short answers.' })
    expect((await call('alice', 'PATCH', `/agents/${agent.id}/learning/notes/${pending.id}`, { status: 'pending_review' })).status).toBe(400)

    expect((await call('alice', 'DELETE', `/agents/${agent.id}/learning/notes/${pending.id}`)).body).toEqual({ id: pending.id, deleted: true })
    expect((await call('alice', 'DELETE', `/agents/${agent.id}/learning/notes/${pending.id}`)).status).toBe(404)
  })

  it('validates kind and content against the kind\'s total', async () => {
    const { call } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true, memory: true })
    const path = `/agents/${agent.id}/learning/notes`
    expect((await call('alice', 'POST', path, { kind: 'agent', content: 'x' })).status).toBe(400)
    expect((await call('alice', 'POST', path, { kind: 'user', content: '   ' })).status).toBe(400)
    expect((await call('alice', 'POST', path, { kind: 'user', content: 'x'.repeat(1_376) })).status).toBe(400)
    expect((await call('alice', 'POST', path, { kind: 'user', content: 'x'.repeat(1_375) })).status).toBe(201)
    expect((await call('alice', 'POST', path, { kind: 'work', content: 'x'.repeat(2_200) })).status).toBe(201)
  })

  it('refuses a note that would pass its kind\'s total with 409 memory_full naming the usage; kinds and pending notes are counted apart', async () => {
    const { call, store } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true, memory: true })
    const path = `/agents/${agent.id}/learning/notes`
    expect((await call('alice', 'POST', path, { kind: 'user', content: 'x'.repeat(1_300) })).status).toBe(201)
    const full = await call('alice', 'POST', path, { kind: 'user', content: 'y'.repeat(76) })
    expect(full.status).toBe(409)
    expect(full.body.error.code).toBe('memory_full')
    expect(full.body.error.message).toContain('1,300/1,375')
    expect((await call('alice', 'POST', path, { kind: 'user', content: 'y'.repeat(75) })).status).toBe(201)
    expect((await call('alice', 'POST', path, { kind: 'work', content: 'w'.repeat(2_000) })).status).toBe(201)
    const pending = await addNote(store, 'alice', agent.id, 9, { content: 'z'.repeat(500) })
    const approve = await call('alice', 'PATCH', `${path}/${pending.id}`, { status: 'active' })
    expect(approve.status).toBe(409)
    expect((await store.agentNotes.get(ownerId('alice'), agent.id, pending.id))?.status).toBe('pending_review')
  })

  it('approving a replacement swaps it for the note it replaces, and shows replaces on the wire', async () => {
    const { call, store } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true, memory: true })
    const old = await addNote(store, 'alice', agent.id, 1, { status: 'active', content: 'x'.repeat(1_375) })
    const next = await addNote(store, 'alice', agent.id, 2, { replaces: old.id, content: 'Prefers short answers.' })
    expect((await call('alice', 'GET', `/agents/${agent.id}/learning`)).body.notes.find((n: { id: string }) => n.id === next.id).replaces).toBe(old.id)
    const res = await call('alice', 'PATCH', `/agents/${agent.id}/learning/notes/${next.id}`, { status: 'active' })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ status: 'active', replaces: null })
    expect(await store.agentNotes.get(ownerId('alice'), agent.id, old.id)).toBeUndefined()
  })

  it('never lets another owner read, create, edit or delete notes (404)', async () => {
    const { call, store } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true, memory: true })
    const note = await addNote(store, 'alice', agent.id, 1)
    const base = `/agents/${agent.id}/learning/notes`
    expect((await call('bob', 'POST', base, { kind: 'user', content: 'x' })).status).toBe(404)
    expect((await call('bob', 'PATCH', `${base}/${note.id}`, { status: 'active' })).status).toBe(404)
    expect((await call('bob', 'DELETE', `${base}/${note.id}`)).status).toBe(404)
    expect((await call('bob', 'DELETE', `/agents/${agent.id}/learning`)).status).toBe(404)
    expect(await store.agentNotes.get(ownerId('alice'), agent.id, note.id)).toMatchObject({ status: 'pending_review', content: 'note 1' })
    // A note id under another of the same owner's agents is not found either.
    const second = await agentFor(call, 'alice', { enabled: true })
    expect((await call('alice', 'PATCH', `/agents/${second.id}/learning/notes/${note.id}`, { status: 'active' })).status).toBe(404)
  })
})

describe('learned skills', () => {
  it('approves a skill, optionally editing it first', async () => {
    const { call, stage, root } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    const row = await stage('alice', agent.id, 'release-notes')
    const res = await call('alice', 'POST', `/agents/${agent.id}/learning/skills/${row.id}/approve`, { body: 'Edited steps.', description: 'Better description' })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ id: row.id, status: 'active', body: 'Edited steps.', description: 'Better description' })
    expect(await readFile(join(skillDir(root, row), 'SKILL.md'), 'utf8')).toContain('Edited steps.')
    expect(spec.response('post', '/v1/agents/{agent_id}/learning/skills/{skill_id}/approve', 200, res.body)).toEqual([])
    expect((await call('alice', 'POST', `/agents/${agent.id}/learning/skills/${row.id}/approve`, { body: 'x', description: 5 })).status).toBe(400)
  })

  it('approves without an edit, and rejects an edit that breaks the skill rules', async () => {
    const { call, stage } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    const first = await stage('alice', agent.id, 'one')
    expect((await call('alice', 'POST', `/agents/${agent.id}/learning/skills/${first.id}/approve`, {})).body).toMatchObject({ status: 'active', body: 'Do the thing.' })
    const second = await stage('alice', agent.id, 'two')
    const bad = await call('alice', 'POST', `/agents/${agent.id}/learning/skills/${second.id}/approve`, { body: '   ' })
    expect(bad.status).toBe(400)
    expect((await call('alice', 'GET', `/agents/${agent.id}/learning`)).body.skills.find((s: { id: string }) => s.id === second.id).status).toBe('pending_review')
  })

  it('deletes a skill and its folder', async () => {
    const { call, stage, root, store } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    const row = await stage('alice', agent.id, 'gone')
    expect((await call('alice', 'DELETE', `/agents/${agent.id}/learning/skills/${row.id}`)).body).toEqual({ id: row.id, deleted: true })
    expect(await store.skills.get(row.id, ownerId('alice'))).toBeUndefined()
    await expect(readFile(join(skillDir(root, row), 'SKILL.md'))).rejects.toThrow()
  })

  it('moves a skill to the library: scope library, no agent, folder moved, gone from the agent list', async () => {
    const { call, stage, root } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    const row = await stage('alice', agent.id, 'shared-idea', 'active')
    const res = await call('alice', 'POST', `/agents/${agent.id}/learning/skills/${row.id}/move-to-library`)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ id: row.id, object: 'agent.skill', scope: 'library', agent_id: null, status: 'active', name: 'shared-idea' })
    expect(await readFile(join(skillDir(root, { ...row, scope: 'library', agent_id: null }), 'SKILL.md'), 'utf8')).toContain('Do the thing.')
    await expect(readFile(join(skillDir(root, row), 'SKILL.md'))).rejects.toThrow()
    expect((await call('alice', 'GET', `/agents/${agent.id}/learning`)).body.skills).toEqual([])
    expect((await call('alice', 'GET', '/agents/skills/installed')).body.data.map((s: { name: string }) => s.name)).toContain('shared-idea')
  })

  it('never lets another owner, or another agent of the same owner, approve, move or delete a skill (404)', async () => {
    const { call, stage, store } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    const other = await agentFor(call, 'alice', { enabled: true })
    const bobsAgent = await agentFor(call, 'bob', { enabled: true })
    const row = await stage('alice', agent.id, 'private-one')
    const attempts: Array<[string, string, string, unknown?]> = [
      ['bob', 'POST', `/agents/${agent.id}/learning/skills/${row.id}/approve`, {}],
      ['bob', 'POST', `/agents/${agent.id}/learning/skills/${row.id}/move-to-library`],
      ['bob', 'DELETE', `/agents/${agent.id}/learning/skills/${row.id}`],
      ['bob', 'POST', `/agents/${bobsAgent.id}/learning/skills/${row.id}/approve`, {}],
      ['bob', 'DELETE', `/agents/${bobsAgent.id}/learning/skills/${row.id}`],
      ['alice', 'POST', `/agents/${other.id}/learning/skills/${row.id}/approve`, {}],
      ['alice', 'DELETE', `/agents/${other.id}/learning/skills/${row.id}`],
    ]
    for (const [owner, method, path, body] of attempts) expect((await call(owner, method, path, body)).status).toBe(404)
    expect(await store.skills.get(row.id, ownerId('alice'))).toMatchObject({ status: 'pending_review', scope: 'agent', agent_id: agent.id })
  })
})

describe('learned skill patches, versions, lock and pin', () => {
  const patchOf = (body: string, reason = 'the user corrected a step') => ({ body, reason, created_at: 1_700_000_000 })

  async function activeWithVersion(call: Awaited<ReturnType<typeof start>>['call'], stage: Awaited<ReturnType<typeof start>>['stage'], agentId: string, root: string) {
    const staged = await stage('alice', agentId, 'release-notes', 'pending_review', '# Release\n\n1. Gather.')
    const approved = await call('alice', 'POST', `/agents/${agentId}/learning/skills/${staged.id}/approve`, {})
    expect(approved.status).toBe(200)
    expect(await readFile(join(skillDir(root, staged), 'SKILL.md'), 'utf8')).toContain('# Release')
    return staged
  }

  it('shows a pending patch, its reason and time, next to the current body', async () => {
    const { call, stage, store } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    const row = await stage('alice', agent.id, 'release-notes', 'active', '# Release\n\n1. Gather.')
    const pending = patchOf('# Release\n\n1. Collect.')
    await store.skills.update(row.id, ownerId('alice'), { pending_patch: pending, locked: true, pinned: true })
    const res = await call('alice', 'GET', `/agents/${agent.id}/learning`)
    expect(res.body.skills[0]).toMatchObject({
      id: row.id,
      body: '# Release\n\n1. Gather.',
      locked: true,
      pinned: true,
      pending_patch: pending,
    })
    expect(spec.response('get', '/v1/agents/{agent_id}/learning', 200, res.body)).toEqual([])
  })

  it('approves a patch with an optional edited body, keeps the old version and clears the patch', async () => {
    const { call, stage, store, root } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    const row = await activeWithVersion(call, stage, agent.id, root)
    await store.skills.update(row.id, ownerId('alice'), { pending_patch: patchOf('# Release\n\n1. Collect.\n2. Verify.') })
    const res = await call('alice', 'POST', `/agents/${agent.id}/learning/skills/${row.id}/patch/approve`, { body: '# Release\n\n1. Collect.\n2. Double-check.' })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ id: row.id, status: 'active', body: '# Release\n\n1. Collect.\n2. Double-check.' })
    expect(res.body.pending_patch).toBeUndefined()
    expect(spec.response('post', '/v1/agents/{agent_id}/learning/skills/{skill_id}/patch/approve', 200, res.body)).toEqual([])
    const versions = await call('alice', 'GET', `/agents/${agent.id}/learning/skills/${row.id}/versions`)
    expect(versions.body.data.map((v: { source: string; version: number }) => [v.version, v.source])).toEqual([[1, 'learned'], [2, 'edited']])
    expect(versions.body.data[1].body).toBe('# Release\n\n1. Collect.\n2. Double-check.')
    expect(spec.response('get', '/v1/agents/{agent_id}/learning/skills/{skill_id}/versions', 200, versions.body)).toEqual([])
  })

  it('rejects a pending patch without changing the skill, and answers 409 when none is pending', async () => {
    const { call, stage, store } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    const row = await stage('alice', agent.id, 'release-notes', 'active', '# Release\n\n1. Gather.')
    await store.skills.update(row.id, ownerId('alice'), { pending_patch: patchOf('# Release\n\n1. Collect.') })
    const rejected = await call('alice', 'DELETE', `/agents/${agent.id}/learning/skills/${row.id}/patch`)
    expect(rejected.status).toBe(200)
    expect(rejected.body).toEqual({ id: row.id, patch_rejected: true })
    expect(spec.response('delete', '/v1/agents/{agent_id}/learning/skills/{skill_id}/patch', 200, rejected.body)).toEqual([])
    expect((await store.skills.get(row.id, ownerId('alice')))?.pending_patch).toBeUndefined()
    expect((await call('alice', 'DELETE', `/agents/${agent.id}/learning/skills/${row.id}/patch`)).body.error.code).toBe('no_patch_pending')
  })

  it('rolls back to an earlier version as a new history entry', async () => {
    const { call, stage, store, root } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    const row = await activeWithVersion(call, stage, agent.id, root)
    await store.skills.update(row.id, ownerId('alice'), { pending_patch: patchOf('# Release\n\n1. Collect.') })
    expect((await call('alice', 'POST', `/agents/${agent.id}/learning/skills/${row.id}/patch/approve`, {})).status).toBe(200)
    const rolled = await call('alice', 'POST', `/agents/${agent.id}/learning/skills/${row.id}/rollback`, { version: 1 })
    expect(rolled.status).toBe(200)
    expect(rolled.body).toMatchObject({ id: row.id, body: '# Release\n\n1. Gather.' })
    expect(spec.response('post', '/v1/agents/{agent_id}/learning/skills/{skill_id}/rollback', 200, rolled.body)).toEqual([])
    const versions = (await call('alice', 'GET', `/agents/${agent.id}/learning/skills/${row.id}/versions`)).body.data as Array<{ version: number; source: string; body: string }>
    expect(versions.map(v => [v.version, v.source])).toEqual([[1, 'learned'], [2, 'edited'], [3, 'rollback']])
    expect(versions[2]?.body).toBe('# Release\n\n1. Gather.')
    expect((await call('alice', 'POST', `/agents/${agent.id}/learning/skills/${row.id}/rollback`, { version: 99 })).status).toBe(404)
    expect((await call('alice', 'POST', `/agents/${agent.id}/learning/skills/${row.id}/rollback`, { version: 'one' })).status).toBe(400)
  })

  it('locks and pins a learned skill; a locked skill refuses approval and rollback with 409', async () => {
    const { call, stage, store, root } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    const row = await activeWithVersion(call, stage, agent.id, root)
    expect((await call('alice', 'PATCH', `/agents/${agent.id}/learning/skills/${row.id}`, { nope: true })).status).toBe(400)
    expect((await call('alice', 'PATCH', `/agents/${agent.id}/learning/skills/${row.id}`, {})).status).toBe(400)
    const changed = await call('alice', 'PATCH', `/agents/${agent.id}/learning/skills/${row.id}`, { locked: true, pinned: true })
    expect(changed.status).toBe(200)
    expect(changed.body).toMatchObject({ locked: true, pinned: true })
    expect(spec.response('patch', '/v1/agents/{agent_id}/learning/skills/{skill_id}', 200, changed.body)).toEqual([])
    await store.skills.update(row.id, ownerId('alice'), { pending_patch: patchOf('# Release\n\n1. Collect.') })
    const approve = await call('alice', 'POST', `/agents/${agent.id}/learning/skills/${row.id}/patch/approve`, {})
    expect(approve.status).toBe(409)
    expect(approve.body.error.code).toBe('skill_locked')
    expect((await call('alice', 'POST', `/agents/${agent.id}/learning/skills/${row.id}/rollback`, { version: 1 })).body.error.code).toBe('skill_locked')
    expect((await store.skills.get(row.id, ownerId('alice')) as SkillRow).pending_patch?.body).toBe('# Release\n\n1. Collect.')
  })

  it('never lets another owner or agent use patch, versions, rollback or lock routes (404)', async () => {
    const { call, stage } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    const other = await agentFor(call, 'alice', { enabled: true })
    const bobsAgent = await agentFor(call, 'bob', { enabled: true })
    const row = await stage('alice', agent.id, 'release-notes', 'active', '# Release\n\n1. Gather.')
    const paths = [
      `/agents/${agent.id}/learning/skills/${row.id}/patch/approve`,
      `/agents/${agent.id}/learning/skills/${row.id}/versions`,
      `/agents/${agent.id}/learning/skills/${row.id}/rollback`,
      `/agents/${agent.id}/learning/skills/${row.id}`,
    ]
    for (const path of paths) {
      const method = path.includes('/versions') ? 'GET' : path.endsWith(`/${row.id}`) ? 'PATCH' : 'POST'
      const input = path.includes('/rollback') ? { version: 1 } : { pinned: true }
      expect((await call('bob', method, path, method === 'GET' ? undefined : input)).status).toBe(404)
      expect((await call('alice', method, path.replace(agent.id, other.id), method === 'GET' ? undefined : input)).status).toBe(404)
    }
    expect((await call('bob', 'DELETE', `/agents/${agent.id}/learning/skills/${row.id}/patch`)).status).toBe(404)
    expect((await call('alice', 'GET', `/agents/${bobsAgent.id}/learning/skills/${row.id}/versions`)).status).toBe(404)
  })
})

describe('DELETE /agents/{id}/learning', () => {
  it('forgets every note and learned skill, keeps settings, and leaves other agents alone', async () => {
    const { call, store, stage } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true, memory: true })
    const other = await agentFor(call, 'alice', { enabled: true })
    await addNote(store, 'alice', agent.id, 1)
    await addNote(store, 'alice', agent.id, 2, { status: 'active' })
    await stage('alice', agent.id, 'one')
    await stage('alice', agent.id, 'two', 'active')
    await addNote(store, 'alice', other.id, 3)
    const res = await call('alice', 'DELETE', `/agents/${agent.id}/learning`)
    expect(res.body).toEqual({ deleted: { notes: 2, skills: 2 } })
    const after = (await call('alice', 'GET', `/agents/${agent.id}/learning`)).body
    expect(after).toMatchObject({ notes: [], skills: [], settings: { enabled: true, memory: true } })
    expect((await call('alice', 'GET', `/agents/${other.id}/learning`)).body.notes).toHaveLength(1)
  })

  it('deleting an agent deletes its notes', async () => {
    const { call, store } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true, memory: true })
    await addNote(store, 'alice', agent.id, 1)
    expect((await call('alice', 'DELETE', `/agents/${agent.id}`)).status).toBe(200)
    expect(await store.agentNotes.list(ownerId('alice') as OwnerId, agent.id)).toEqual([])
  })
})

describe('recall search and the curator routes', () => {
  it('searches only this owner\'s agent chats and answers 404 for another owner', async () => {
    const { call, store } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    await store.learningData.indexMessages(ownerId('alice'), agent.id, 'sess_1', [{ role: 'user', text: 'How do I deploy the staging server?' }, { role: 'assistant', text: 'Run docker compose up.' }])
    const found = await call('alice', 'GET', `/agents/${agent.id}/learning/search?q=deploy+staging`)
    expect(found.status).toBe(200)
    expect(found.body).toMatchObject({ object: 'agent.learning.search', mode: 'discover', results: [{ session_id: 'sess_1' }] })
    expect(spec.response('get', '/v1/agents/{agent_id}/learning/search', 200, found.body)).toEqual([])
    const read = await call('alice', 'GET', `/agents/${agent.id}/learning/search?session_id=sess_1&read=head`)
    expect(read.body).toMatchObject({ mode: 'read', total_messages: 2 })
    expect((await call('alice', 'GET', `/agents/${agent.id}/learning/search`)).status).toBe(400)
    expect((await call('bob', 'GET', `/agents/${agent.id}/learning/search?q=deploy`)).status).toBe(404)
    await call('bob', 'POST', '/agents', { model: 'm', name: 'Other', description: 'd', learning: { enabled: true } })
  })

  it('lists archived skills apart, restores one, and forgetting clears the index', async () => {
    const { call, store, stage } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    const kept = await stage('alice', agent.id, 'kept-skill', 'active')
    const old = await stage('alice', agent.id, 'old-skill', 'active')
    await store.skills.update(old.id, ownerId('alice'), { lifecycle: 'archived' })
    await store.learningData.putCurator(ownerId('alice'), agent.id, { last_run_at: 1_700_000_000, proposals: 1 })
    const listed = await call('alice', 'GET', `/agents/${agent.id}/learning`)
    expect(listed.body.skills.map((s: { id: string }) => s.id)).toEqual([kept.id])
    expect(listed.body.archived.map((s: { id: string }) => s.id)).toEqual([old.id])
    expect(listed.body.curator).toEqual({ last_run_at: 1_700_000_000, proposals: 1 })
    expect(spec.response('get', '/v1/agents/{agent_id}/learning', 200, listed.body)).toEqual([])

    expect((await call('bob', 'POST', `/agents/${agent.id}/learning/skills/${old.id}/restore`)).status).toBe(404)
    const restored = await call('alice', 'POST', `/agents/${agent.id}/learning/skills/${old.id}/restore`)
    expect(restored.status).toBe(200)
    expect(restored.body).toMatchObject({ lifecycle: 'active' })
    expect(restored.body.last_used_at).toBeGreaterThan(1_700_000_000)
    expect(spec.response('post', '/v1/agents/{agent_id}/learning/skills/{skill_id}/restore', 200, restored.body)).toEqual([])

    await store.learningData.indexMessages(ownerId('alice'), agent.id, 'sess_1', [{ role: 'user', text: 'deploy staging' }])
    expect((await call('alice', 'DELETE', `/agents/${agent.id}/learning`)).status).toBe(200)
    expect(await store.learningData.searchSessions(ownerId('alice'), agent.id, 'deploy', 5)).toEqual([])
  })

  it('approving a merge proposal archives the skills it replaces, except a pinned one', async () => {
    const { call, store, stage } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    const a = await stage('alice', agent.id, 'deploy-a', 'active')
    const b = await stage('alice', agent.id, 'deploy-b', 'active')
    await store.skills.update(b.id, ownerId('alice'), { pinned: true })
    const merged = await stage('alice', agent.id, 'deploy-merged', 'pending_review')
    await store.skills.update(merged.id, ownerId('alice'), { merge_sources: ['deploy-a', 'deploy-b'] })
    const approved = await call('alice', 'POST', `/agents/${agent.id}/learning/skills/${merged.id}/approve`, {})
    expect(approved.status).toBe(200)
    expect((await store.skills.get(a.id, ownerId('alice')))?.lifecycle).toBe('archived')
    expect((await store.skills.get(b.id, ownerId('alice')))?.lifecycle).not.toBe('archived')
    expect((await store.skills.get(merged.id, ownerId('alice')))?.merge_sources).toBeNull()
  })
})

describe('POST /agents/{id}/learning/learn', () => {
  it('starts a chat of the agent and answers with its id; refuses an agent that does not learn', async () => {
    const prompts: string[] = []
    const { call } = await start(true, async (_owner, _agent, prompt) => { prompts.push(prompt); return 'sess_learn' })
    const off = await agentFor(call, 'alice')
    const refused = await call('alice', 'POST', `/agents/${off.id}/learning/learn`, { source: 'notes' })
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('learning_disabled')
    const on = await agentFor(call, 'alice', { enabled: true })
    const started = await call('alice', 'POST', `/agents/${on.id}/learning/learn`, { source: 'https://example.test/notes' })
    expect(started.status).toBe(202)
    expect(spec.response('post', '/v1/agents/{agent_id}/learning/learn', 202, started.body)).toEqual([])
    expect(started.body.session_id).toBe('sess_learn')
    expect(prompts[0]).toContain('https://example.test/notes')
    expect((await call('bob', 'POST', `/agents/${on.id}/learning/learn`, { source: 'x' })).status).toBe(404)
    expect((await call('alice', 'POST', `/agents/${on.id}/learning/learn`, { source: 'x'.repeat(20_001) })).status).toBe(400)
  })

  it('says so when self-learning is off for the server', async () => {
    const { call } = await start(false)
    const on = await agentFor(call, 'alice', { enabled: true })
    expect((await call('alice', 'POST', `/agents/${on.id}/learning/learn`, { source: 'x' })).body.error.code).toBe('learning_unavailable')
  })
})

describe('support files of a learned skill', () => {
  it('stay beside SKILL.md when a correction is approved', async () => {
    const { call, store, root, api } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    const pkg = packageFromEditor({ name: 'handbook', description: 'A handbook skill', body: '# Handbook\n\n1. Read the index.' }, new Set(), [
      { path: 'references/ch1.md', bytes: new TextEncoder().encode('# Chapter 1\n\n- rule') },
      { path: 'templates/report.txt', bytes: new TextEncoder().encode('Report: {{x}}') },
    ])
    const row = await stageSkill(api.installDeps(), ownerId('alice'), pkg, { scope: 'agent', agentId: agent.id }, 'chat', null, 'active')
    await store.skills.update(row.id, ownerId('alice'), { pending_patch: { body: '# Handbook\n\n1. Read the index.\n2. Check.', reason: 'fix', created_at: 1 } })
    expect((await call('alice', 'POST', `/agents/${agent.id}/learning/skills/${row.id}/patch/approve`, {})).status).toBe(200)
    const dir = skillDir(root, row)
    expect(await readFile(join(dir, 'SKILL.md'), 'utf8')).toContain('2. Check.')
    expect(await readFile(join(dir, 'references', 'ch1.md'), 'utf8')).toContain('Chapter 1')
    expect(await readFile(join(dir, 'templates', 'report.txt'), 'utf8')).toBe('Report: {{x}}')
  })
})

describe('GET /agents/{id}/learning/activity', () => {
  it('lists the latest reviews of this agent, newest first, and is 404 for another owner', async () => {
    const { call, store } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    const ledger = store.learningLedger
    const detail = (sessionId: string, reason: string) => ({ sessionId, trigger: 'user', outcome: 'decision', decision: { kind: 'none', reason }, proposals: 0, tools: ['learning_list'], inputTokens: 100, outputTokens: 20, durationMs: 900 })
    await ledger.appendAudit(ownerId('alice'), agent.id, { at: 1000, action: 'review-decision', detail: detail('sess_1', 'older') })
    await ledger.appendAudit(ownerId('alice'), agent.id, { at: 2000, action: 'review-decision', detail: { ...detail('sess_2', 'newer'), proposals: 1, decision: { kind: 'skill' } } })
    await ledger.appendAudit(ownerId('alice'), agent.id, { at: 3000, action: 'review-cap', detail: {} })
    const res = await call('alice', 'GET', `/agents/${agent.id}/learning/activity?limit=5`)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ object: 'agent.learning.activity', agent_id: agent.id })
    const data = (res.body as { data: Array<Record<string, unknown>> }).data
    expect(data.map(row => row['session_id'])).toEqual(['sess_2', 'sess_1'])
    expect(data[0]).toMatchObject({ decision: { kind: 'skill' }, proposals: 1, tools: ['learning_list'], input_tokens: 100, duration_ms: 900 })
    expect(spec.response('get', '/v1/agents/{agent_id}/learning/activity', 200, res.body)).toEqual([])
    expect((await call('bob', 'GET', `/agents/${agent.id}/learning/activity`)).status).toBe(404)
  })
})

describe('learning that fails', () => {
  it('is said on the agent and in the Inbox after three in a row, stays away once dismissed, and ends with a success', async () => {
    const { call, store, api } = await start()
    const agent = await agentFor(call, 'alice', { enabled: true })
    let at = Math.floor(Date.now() / 1000) - 100
    const review = async (outcome: 'failed' | 'decision') => {
      const decision = outcome === 'failed' ? { kind: 'failed', reason: 'self-learning: review fork failed: self-learning: the reviewer model reported an error: 401 no key' } : { kind: 'none' }
      await store.learningLedger.appendAudit(ownerId('alice'), agent.id, { at: at++, action: 'review-decision', detail: { outcome, decision } })
      api.learningReviewed(ownerId('alice'), agent.id)
      await vi.waitFor(async () => { await (api as unknown as { problems: { settled(): Promise<void> } }).problems.settled() })
    }
    const learning = async () => (await call('alice', 'GET', `/agents/${agent.id}/learning`)).body
    const problems = async () => (await call('alice', 'GET', '/agents/problems')).body.data as Array<{ id: string; kind: string; title: string; agent_id: string; actions: string[] }>

    expect((await learning()).trouble).toBeNull()
    await review('decision')
    await review('failed')
    await review('failed')
    expect((await learning()).trouble).toMatchObject({ failures: 2, last: at - 1, since: at - 2, reason: 'the reviewer model reported an error: 401 no key' })
    expect(await problems()).toEqual([])
    await review('failed')
    expect(spec.response('get', '/v1/agents/{agent_id}/learning', 200, await learning())).toEqual([])
    const [problem, ...more] = await problems()
    expect(more).toEqual([])
    expect(problem).toMatchObject({ kind: 'learning_failed', agent_id: agent.id, title: 'Helper cannot learn from its chats: 3 tries in a row failed', actions: ['open', 'dismiss'] })

    await call('alice', 'POST', `/agents/problems/${problem!.id}/dismiss`)
    await review('failed')
    expect(await problems()).toEqual([])
    await review('decision')
    expect((await learning()).trouble).toBeNull()
    at += 200
    for (let i = 0; i < 3; i++) await review('failed')
    expect(await problems()).toHaveLength(1)
    await review('decision')
    expect(await problems()).toEqual([])
  })
})

describe('GET /agents/learning/usage', () => {
  it('totals this month per agent for the caller only', async () => {
    const { call, store } = await start()
    const at = Math.floor(Date.now() / 1000)
    await store.learningLedger.recordReview(ownerId('alice'), 'agent_a', { at, input_tokens: 10, output_tokens: 5, outcome: 'decision' })
    await store.learningLedger.recordReview(ownerId('bob'), 'agent_a', { at, input_tokens: 99, output_tokens: 1, outcome: 'decision' })
    const res = await call('alice', 'GET', '/agents/learning/usage')
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ reviews: 1, tokens: 15, reviews_today: 1, agents: [{ agent_id: 'agent_a', reviews: 1, input_tokens: 10, output_tokens: 5 }] })
    expect(spec.response('get', '/v1/agents/learning/usage', 200, res.body)).toEqual([])
  })
})
