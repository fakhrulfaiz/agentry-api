/**
 * `Store` behavior, run against the in-memory fake and against Postgres
 * (Testcontainers) so the fake that backs the gateway tests cannot drift.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { ownerId, type OwnerId } from '../src/auth/authenticator.ts'
import type { EnvironmentRecord, EnvironmentTemplate } from '../src/environment-types.ts'
import type { OAIProject, SessionConfig } from '../src/types.ts'
import { materializeAgent } from '../src/agent-records.ts'
import { migrate } from '../src/store/migrate.ts'
import { openPostgresStore } from '../src/store/postgres.ts'
import { openSqliteStore } from '../src/store/sqlite/open.ts'
import { guardStore, InvalidCursorError, SkillNameTakenError, StoreUnavailableError, type AgentNoteRow, type FileRow, type SessionIndexRow, type SkillRow, type Store } from '../src/store/store.ts'
import type { Workflow, WorkflowRunRecord, WorkflowStepRecord, WorkflowVersionRecord } from '../src/workflows/types.ts'
import { MemoryStore } from './support/memory-store.ts'
import { startPostgres, type TestPostgres } from './support/postgres.ts'

const A = ownerId('owner-a')
const B = ownerId('owner-b')

interface Harness {
  /** A store with no records. */
  fresh(): Promise<Store>
}

let postgres: TestPostgres | undefined
let shared: Store | undefined

const SKIP_PG = process.env.SPIKE_SKIP_PG === '1'

beforeAll(async () => {
  if (SKIP_PG) return
  postgres = await startPostgres()
  const url = await postgres.createDatabase('contract')
  await migrate(url)
  shared = await openPostgresStore(url)
}, 180_000)

afterAll(async () => {
  await shared?.close()
  await postgres?.stop()
})

const harnesses: Array<[string, Harness]> = [
  ['memory', { fresh: () => Promise.resolve(new MemoryStore()) }],
  ['sqlite', { fresh: () => openSqliteStore(':memory:') }],
  ...(SKIP_PG ? [] : [['postgres', {
    async fresh() {
      const client = new pg.Client({ connectionString: await contractUrl() })
      await client.connect()
      try {
        await client.query('truncate sandbox_services, addons, workflow_deliveries, workflow_steps, workflow_runs, workflow_versions, workflows, model_kinds, notification_settings, published_sites, replays, usage_events, usage_prices, usage_settings, problems, room_queue, room_messages, rooms, bot_profiles, bot_departments, agentry_presets, mcp_servers, kanban_cards, channel_bindings, channel_pairing_codes, channel_configs, admin_audit, learning_state, learning_audit, learning_reviews, learning_curator, learning_session_docs, agent_notes, app_edits, app_tools, external_runs, library_sources, owner_secrets, skill_versions, skills, files, sessions, projects, environments, environment_templates, agents, owners')
      } finally {
        await client.end()
      }
      return shared!
    },
  }] as [string, Harness]]),
]

async function contractUrl(): Promise<string> {
  const next = new URL(postgres!.url)
  next.pathname = '/contract'
  return next.toString()
}

function sessionRow(id: string, owner: OwnerId, overrides: Partial<SessionIndexRow> = {}): SessionIndexRow {
  const at = overrides.createdAt ?? new Date('2026-11-08T10:00:00.000Z')
  return {
    id,
    ownerId: owner,
    agentId: null,
    environmentId: null,
    projectId: null,
    dshSessionId: id,
    status: 'idle',
    lastError: null,
    model: 'deepseek-chat',
    reasoningEffort: null,
    body: null,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  }
}

function fileRow(id: string, owner: OwnerId, overrides: Partial<FileRow> = {}): FileRow {
  return {
    id,
    ownerId: owner,
    name: 'notes.txt',
    mediaType: 'text/plain',
    bytes: 100,
    sha256: 'a'.repeat(64),
    status: 'staged',
    sessionId: null,
    attachment: null,
    workspacePath: null,
    createdAt: new Date('2026-11-10T10:00:00.000Z'),
    attachedAt: null,
    ...overrides,
  }
}

function template(id: string, name: string): EnvironmentTemplate {
  return { id, object: 'environment.template', name, provider: 'local', config: { image: 'base' }, created_at: 1 }
}

function environment(id: string, status: EnvironmentRecord['status']): EnvironmentRecord {
  return {
    id,
    object: 'environment',
    status,
    provider: 'local',
    provider_metadata: { workspace_directory: `/w/${id}` },
    created_at: 1,
  }
}

function project(id: string, name: string, overrides: Partial<OAIProject> = {}): OAIProject {
  return {
    id,
    object: 'project',
    name,
    status: 'active',
    pinned: false,
    agent_id: null,
    environment: null,
    archived_at: null,
    created_at: 1_800,
    updated_at: 1_800,
    ...overrides,
  }
}

describe.each(harnesses)('Store contract (%s)', (_name, harness) => {
  it('owner scoping: another owner cannot read, list, update, or delete a record', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    const agent = await store.agents.create(A, materializeAgent({ model: 'deepseek-chat', name: 'mine' }))
    expect(await store.agents.get(A, agent.id)).toEqual(agent)
    expect(await store.agents.get(B, agent.id)).toBeUndefined()
    expect((await store.agents.list(B, { limit: 20 })).data).toEqual([])
    expect(await store.agents.update(B, agent.id, { ...agent, name: 'stolen' })).toBeUndefined()
    expect(await store.agents.delete(B, agent.id)).toBe(false)
    expect((await store.agents.get(A, agent.id))?.name).toBe('mine')
    expect(await store.agents.delete(A, agent.id)).toBe(true)
    expect(await store.agents.get(A, agent.id)).toBeUndefined()
    expect(await store.agents.delete(A, agent.id)).toBe(false)
  })

  it('ensureOwner is idempotent and records need an existing owner', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(A)
    await expect(store.agents.create(ownerId('nobody'), materializeAgent({ model: 'm' }))).rejects.toThrow()
    await expect(store.sessions.insert(sessionRow('sess_x', ownerId('nobody')))).rejects.toThrow()
  })

  it('update replaces the stored record', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    const agent = await store.agents.create(A, materializeAgent({ model: 'deepseek-chat', name: 'a', metadata: { k: 'v' } }))
    const replaced = { ...agent, name: 'b', metadata: {}, updated_at: agent.updated_at + 5 }
    expect(await store.agents.update(A, agent.id, replaced)).toEqual(replaced)
    expect(await store.agents.get(A, agent.id)).toEqual(replaced)
    expect(await store.agents.update(A, 'missing', replaced)).toBeUndefined()
  })

  it('pages owned records newest first by insertion, with after and asc order', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    const ids: string[] = []
    for (const name of ['one', 'two', 'three']) {
      ids.push((await store.agents.create(A, materializeAgent({ model: 'deepseek-chat', name }))).id)
    }
    const [one, two, three] = ids as [string, string, string]
    const first = await store.agents.list(A, { limit: 2 })
    expect(first).toMatchObject({ object: 'list', first_id: three, last_id: two, has_more: true })
    expect(first.data.map(agent => agent.id)).toEqual([three, two])
    const second = await store.agents.list(A, { limit: 2, after: two })
    expect(second.data.map(agent => agent.id)).toEqual([one])
    expect(second.has_more).toBe(false)
    expect((await store.agents.list(A, { limit: 20, order: 'asc' })).data.map(agent => agent.id)).toEqual([one, two, three])
    expect((await store.agents.list(A, { limit: 20, order: 'asc', after: one })).data.map(agent => agent.id)).toEqual([two, three])
    expect((await store.agents.list(A, { limit: 20, after: 'agent_unknown' })).data.map(agent => agent.id)).toEqual([three, two, one])
    expect(await store.agents.list(A, { limit: 2, after: one })).toEqual({ object: 'list', data: [], first_id: null, last_id: null, has_more: false })
  })

  it('stores templates and environments per owner', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    await store.templates.create(A, template('tpl_1', 'base'))
    expect((await store.templates.get(A, 'tpl_1'))?.name).toBe('base')
    expect(await store.templates.get(B, 'tpl_1')).toBeUndefined()
    await store.environments.create(A, environment('env_1', 'pending'))
    const connected = { ...environment('env_1', 'connected'), updated_at: 2 }
    expect(await store.environments.update(A, 'env_1', connected)).toEqual(connected)
    expect((await store.environments.list(A, { limit: 20 })).data).toEqual([connected])
    expect((await store.environments.list(B, { limit: 20 })).data).toEqual([])
    expect(await store.templates.delete(A, 'tpl_1')).toBe(true)
  })

  it('files: another owner cannot read, claim, release, or delete a staged file', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    await store.files.insert(fileRow('file_a', A))
    expect(await store.files.get('file_a', A)).toEqual(fileRow('file_a', A))
    expect(await store.files.get('file_a', B)).toBeUndefined()
    expect(await store.files.getMany(B, ['file_a'])).toEqual([])
    expect(await store.files.claim(B, ['file_a'], 'sess_1')).toBeUndefined()
    expect(await store.files.deleteStaged('file_a', B)).toBeUndefined()
    expect((await store.files.get('file_a', A))?.status).toBe('staged')
    await expect(store.files.insert(fileRow('file_a', A))).rejects.toThrow()
    await expect(store.files.insert(fileRow('file_x', ownerId('nobody')))).rejects.toThrow()
  })

  it('files: list is owner-scoped, newest first, paged and filtered by status', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    for (const [i, id] of ['file_l1', 'file_l2', 'file_l3'].entries()) await store.files.insert(fileRow(id, A, { createdAt: new Date(Date.UTC(2026, 10, 10, 10, i)) }))
    await store.files.insert(fileRow('file_lb', B))
    await store.files.claim(A, ['file_l2'], 'sess_1')
    const first = await store.files.list(A, { limit: 2 })
    expect(first.data.map(row => row.id)).toEqual(['file_l3', 'file_l2'])
    expect(first.hasMore).toBe(true)
    const rest = await store.files.list(A, { limit: 2, after: 'file_l2' })
    expect(rest.data.map(row => row.id)).toEqual(['file_l1'])
    expect(rest.hasMore).toBe(false)
    expect((await store.files.list(A, { limit: 10, status: 'attached' })).data.map(row => row.id)).toEqual(['file_l2'])
  })

  it('files: claim is all or nothing and a second claim of the same file loses', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.files.insert(fileRow('file_1', A))
    await store.files.insert(fileRow('file_2', A))
    expect(await store.files.claim(A, ['file_1', 'file_missing'], 'sess_1')).toBeUndefined()
    expect((await store.files.get('file_1', A))?.status).toBe('staged')
    expect(await store.files.claim(A, ['file_1', 'file_1'], 'sess_1')).toBeUndefined()
    const claimed = await store.files.claim(A, ['file_2', 'file_1'], 'sess_1')
    expect(claimed?.map(row => row.id)).toEqual(['file_2', 'file_1'])
    expect(claimed?.every(row => row.status === 'attached' && row.sessionId === 'sess_1' && row.attachedAt !== null)).toBe(true)
    expect(await store.files.claim(A, ['file_1'], 'sess_2')).toBeUndefined()
    const raced = await Promise.all([store.files.insert(fileRow('file_r', A)).then(() => store.files.claim(A, ['file_r'], 's1')), store.files.claim(A, ['file_r'], 's2')])
    expect(raced.filter(result => result !== undefined).length).toBeLessThanOrEqual(1)
  })

  it('files: markAttached, listForSession, release, and deleteStaged on an attached row', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    await store.files.insert(fileRow('file_1', A))
    await store.files.claim(A, ['file_1'], 'sess_1')
    expect(await store.files.listForSession(A, 'sess_1')).toEqual([])
    const attachment = { kind: 'file' as const, ref: { attachmentId: AttachmentId('abc'), name: 'notes.txt', bytes: 100 } }
    await store.files.markAttached('file_1', B, { attachment, workspacePath: 'uploads/other.txt' })
    expect(await store.files.listForSession(A, 'sess_1')).toEqual([])
    await store.files.markAttached('file_1', A, { attachment, workspacePath: 'uploads/notes.txt' })
    const listed = await store.files.listForSession(A, 'sess_1')
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({ id: 'file_1', attachment, workspacePath: 'uploads/notes.txt', status: 'attached' })
    expect(await store.files.listForSession(B, 'sess_1')).toEqual([])
    expect(await store.files.deleteStaged('file_1', A)).toBe('attached')
    expect(await store.files.stagedBytes(A)).toBe(0)
    await store.files.release(B, ['file_1'])
    expect((await store.files.get('file_1', A))?.status).toBe('attached')
    await store.files.release(A, ['file_1'])
    expect(await store.files.get('file_1', A)).toEqual(fileRow('file_1', A))
    expect(await store.files.stagedBytes(A)).toBe(100)
  })

  it('files: staged bytes, expiry, staged ids, and session cleanup', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    await store.files.insert(fileRow('file_old', A, { createdAt: new Date('2026-11-08T00:00:00.000Z'), bytes: 10 }))
    await store.files.insert(fileRow('file_new', A, { bytes: 20 }))
    await store.files.insert(fileRow('file_b', B, { createdAt: new Date('2026-11-07T00:00:00.000Z'), bytes: 5 }))
    await store.files.insert(fileRow('file_att', A, { createdAt: new Date('2026-11-01T00:00:00.000Z') }))
    await store.files.claim(A, ['file_att'], 'sess_9')
    expect(await store.files.stagedBytes(A)).toBe(30)
    expect(await store.files.stagedBytes(B)).toBe(5)
    expect(await store.files.stagedIds(['file_old', 'file_att', 'file_nope'])).toEqual(new Set(['file_old']))
    expect(await store.files.stagedIds([])).toEqual(new Set())
    const expired = await store.files.expireStaged(new Date('2026-11-09T00:00:00.000Z'))
    expect(expired.map(row => row.id).sort()).toEqual(['file_b', 'file_old'])
    expect(await store.files.get('file_old', A)).toBeUndefined()
    expect((await store.files.get('file_att', A))?.status).toBe('attached')
    expect(await store.files.deleteForSession(B, 'sess_9')).toBe(0)
    expect(await store.files.deleteForSession(A, 'sess_9')).toBe(1)
    expect(await store.files.get('file_att', A)).toBeUndefined()
    expect(await store.files.deleteStaged('file_new', A)).toMatchObject({ id: 'file_new' })
    expect(await store.files.deleteStaged('file_new', A)).toBeUndefined()
  })

  it('reads, updates, and deletes session rows per owner', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    const row = sessionRow('sess_1', A, { agentId: 'agent_1', reasoningEffort: 'low' })
    await store.sessions.insert(row)
    expect(await store.sessions.get('sess_1', A)).toEqual(row)
    expect(await store.sessions.get('sess_1', 'any')).toEqual(row)
    expect(await store.sessions.get('sess_1', B)).toBeUndefined()
    expect(await store.sessions.update('sess_1', B, { status: 'failed' })).toBeUndefined()
    const at = new Date('2020-01-01T00:00:00.000Z')
    const updated = await store.sessions.update('sess_1', A, { status: 'failed', lastError: 'boom', model: 'deepseek-v4', updatedAt: at })
    expect(updated).toEqual({ ...row, status: 'failed', lastError: 'boom', model: 'deepseek-v4', updatedAt: at })
    const cleared = await store.sessions.update('sess_1', 'any', { lastError: null, reasoningEffort: null })
    expect(cleared).toMatchObject({ lastError: null, reasoningEffort: null, status: 'failed' })
    expect(cleared!.updatedAt.getTime()).toBeGreaterThan(at.getTime())
    expect(await store.sessions.update('missing', 'any', { status: 'idle' })).toBeUndefined()
    expect(await store.sessions.delete('sess_1', B)).toBe(false)
    expect(await store.sessions.delete('sess_1', A)).toBe(true)
    expect(await store.sessions.get('sess_1', 'any')).toBeUndefined()
  })

  it('sessions keep the resolved setup in body; rows without one read back null', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    const body: SessionConfig = {
      agent: materializeAgent({ model: 'deepseek-chat', instructions: 'be brief' }),
      environment: { type: 'local', workspace_directory: '/w/sess_b' },
      metadata: { k: 'v' },
      vault_ids: ['vault_1'],
    }
    await store.sessions.insert(sessionRow('sess_b', A, { body }))
    await store.sessions.insert(sessionRow('sess_n', A))
    expect((await store.sessions.get('sess_b', A))?.body).toEqual(body)
    expect((await store.sessions.get('sess_n', A))?.body).toBeNull()
    const next: SessionConfig = { ...body, metadata: {} }
    expect((await store.sessions.update('sess_n', A, { body: next }))?.body).toEqual(next)
    expect((await store.sessions.update('sess_b', A, { status: 'failed' }))?.body).toEqual(body)
  })

  it('sessions.list can leave out sessions that carry a metadata key', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    const body = (metadata: Record<string, string>) => ({ metadata, vault_ids: [] }) as unknown as NonNullable<SessionIndexRow['body']>
    await store.sessions.insert(sessionRow('sess_plain', A, { body: body({}) }))
    await store.sessions.insert(sessionRow('sess_none', A, { body: null }))
    await store.sessions.insert(sessionRow('sess_room', A, { body: body({ room_id: 'room_1' }) }))
    const page = await store.sessions.list({ owner: A, withoutMetadataKey: 'room_id', limit: 10 })
    expect(page.data.map(row => row.id).sort()).toEqual(['sess_none', 'sess_plain'])
  })

  it('sessions.mergeMetadata merges and deletes keys atomically, and sessions.list filters by metadata', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    const body = (metadata: Record<string, string>): SessionConfig => ({
      agent: materializeAgent({ model: 'deepseek-chat' }),
      environment: { type: 'none' },
      metadata,
      vault_ids: [],
    })
    await store.sessions.insert(sessionRow('sess_m1', A, { body: body({ title: 'T' }), createdAt: new Date(1000) }))
    await store.sessions.insert(sessionRow('sess_m2', A, { body: body({}), createdAt: new Date(2000) }))
    await store.sessions.insert(sessionRow('sess_m3', B, { body: body({ starred: 'true' }), createdAt: new Date(3000) }))
    await store.sessions.insert(sessionRow('sess_nobody', A, { createdAt: new Date(4000) }))
    await Promise.all([
      store.sessions.mergeMetadata('sess_m1', A, { starred: 'true' }),
      store.sessions.mergeMetadata('sess_m1', A, { color: 'red' }),
    ])
    expect((await store.sessions.get('sess_m1', A))?.body?.metadata).toEqual({ title: 'T', starred: 'true', color: 'red' })
    expect((await store.sessions.mergeMetadata('sess_m1', A, { color: null }))?.body?.metadata).toEqual({ title: 'T', starred: 'true' })
    expect(await store.sessions.mergeMetadata('sess_m1', B, { x: 'y' })).toBeUndefined()
    expect(await store.sessions.mergeMetadata('sess_nobody', A, { x: 'y' })).toBeUndefined()
    const ids = async (metadata: Record<string, string>) => (await store.sessions.list({ owner: A, metadata, limit: 10 })).data.map(row => row.id)
    expect(await ids({ starred: 'true' })).toEqual(['sess_m1'])
    expect(await ids({ starred: 'true', title: 'T' })).toEqual(['sess_m1'])
    expect(await ids({ starred: 'false' })).toEqual([])
  })

  it('sessions.list filters by owner, agent, status, and time, newest first, in disjoint cursor pages', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    const at = (minute: number) => new Date(Date.UTC(2026, 10, 8, 10, minute))
    await store.sessions.insert(sessionRow('sess_a1', A, { createdAt: at(1), agentId: 'agent_x' }))
    await store.sessions.insert(sessionRow('sess_a2', A, { createdAt: at(2), status: 'in_progress' }))
    await store.sessions.insert(sessionRow('sess_a3', A, { createdAt: at(3), agentId: 'agent_x', status: 'in_progress' }))
    // Same createdAt: order falls back to id, descending.
    await store.sessions.insert(sessionRow('sess_a4b', A, { createdAt: at(4) }))
    await store.sessions.insert(sessionRow('sess_a4a', A, { createdAt: at(4) }))
    await store.sessions.insert(sessionRow('sess_b1', B, { createdAt: at(5), agentId: 'agent_x' }))

    const ids = (rows: { data: SessionIndexRow[] }) => rows.data.map(row => row.id)
    expect(ids(await store.sessions.list({ owner: A, limit: 20 }))).toEqual(['sess_a4b', 'sess_a4a', 'sess_a3', 'sess_a2', 'sess_a1'])
    expect(ids(await store.sessions.list({ owner: 'any', limit: 20, agentId: 'agent_x' }))).toEqual(['sess_b1', 'sess_a3', 'sess_a1'])
    expect(ids(await store.sessions.list({ owner: A, limit: 20, status: 'in_progress' }))).toEqual(['sess_a3', 'sess_a2'])
    expect(ids(await store.sessions.list({ owner: A, limit: 20, from: at(2), to: at(4) }))).toEqual(['sess_a3', 'sess_a2'])

    const seen: string[] = []
    let cursor: string | null | undefined
    let pages = 0
    do {
      const page = await store.sessions.list({ owner: A, limit: 2, ...(cursor ? { cursor } : {}) })
      seen.push(...ids(page))
      cursor = page.nextCursor
      pages += 1
    } while (cursor !== null)
    expect(pages).toBe(3)
    expect(seen).toEqual(['sess_a4b', 'sess_a4a', 'sess_a3', 'sess_a2', 'sess_a1'])
    const last = await store.sessions.list({ owner: A, limit: 5 })
    expect(last.nextCursor).toBeNull()

    await expect(store.sessions.list({ owner: A, limit: 2, cursor: 'not-a-cursor' })).rejects.toBeInstanceOf(InvalidCursorError)
  })

  it('listResumable returns in_progress and requires_action only, across owners', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    const statuses: Array<SessionIndexRow['status']> = ['idle', 'in_progress', 'requires_action', 'failed', 'interrupted']
    for (const [index, status] of statuses.entries()) {
      await store.sessions.insert(sessionRow(`sess_${status}`, index % 2 === 0 ? A : B, {
        status,
        createdAt: new Date(Date.UTC(2026, 10, 8, 10, index)),
      }))
    }
    expect((await store.sessions.listResumable()).map(row => row.id)).toEqual(['sess_in_progress', 'sess_requires_action'])
  })

  it('ownersOf returns the owner of existing ids only, and an empty map for no ids', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    await store.sessions.insert(sessionRow('sess_o1', A))
    await store.sessions.insert(sessionRow('sess_o2', B))
    expect(await store.sessions.ownersOf(['sess_o1', 'sess_missing', 'sess_o2'])).toEqual(new Map([['sess_o1', A], ['sess_o2', B]]))
    expect(await store.sessions.ownersOf([])).toEqual(new Map())
  })

  it('accepts audit entries', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await expect(store.audit({ actor: A, action: 'sessions.list', target: '*' })).resolves.toBeUndefined()
  })
})

describe.each(harnesses)('Projects store (%s)', (_name, harness) => {
  describe('projects', () => {
    it('creates and reads a project within its owner', async () => {
      const store = await harness.fresh()
      await store.ensureOwner(A)
      await store.ensureOwner(B)
      const row = project('proj_1', 'Alpha', { agent_id: 'agent_1', environment: { type: 'none' }, pinned: true })
      expect(await store.projects.create(A, row)).toEqual(row)
      expect(await store.projects.get(A, row.id)).toEqual(row)
      const renamed = { ...row, name: 'Renamed', updated_at: row.updated_at + 1 }
      expect(await store.projects.update(A, row.id, renamed)).toEqual(renamed)
      expect(await store.projects.get(A, row.id)).toEqual(renamed)
      expect(await store.projects.delete(A, row.id)).toBe(true)
      expect(await store.projects.get(A, row.id)).toBeUndefined()
    })

    it("treats another owner's project as absent", async () => {
      const store = await harness.fresh()
      await store.ensureOwner(A)
      await store.ensureOwner(B)
      const row = project('proj_1', 'Alpha')
      await store.projects.create(A, row)
      expect(await store.projects.get(B, row.id)).toBeUndefined()
      expect((await store.projects.list({ owner: B, limit: 20 })).data).toEqual([])
      expect(await store.projects.update(B, row.id, { ...row, name: 'stolen' })).toBeUndefined()
      expect(await store.projects.delete(B, row.id)).toBe(false)
      expect(await store.projects.get(A, row.id)).toEqual(row)
    })

    it('lists active, archived and all projects with correct paging', async () => {
      const store = await harness.fresh()
      await store.ensureOwner(A)
      await store.ensureOwner(B)
      for (const row of [
        project('proj_1', 'one'),
        project('proj_2', 'two'),
        project('proj_3', 'three', { status: 'archived', archived_at: 1_900 }),
        project('proj_4', 'four'),
      ]) {
        await store.projects.create(A, row)
      }
      await store.projects.create(B, project('proj_b', 'foreign'))
      const ids = async (q: { status?: 'active' | 'archived' | 'all'; limit: number; after?: string; order?: 'asc' | 'desc' }) => (await store.projects.list({ owner: A, ...q })).data.map(row => row.id)
      // The archived row between `proj_4` and `proj_2` must not consume a page slot.
      const first = await store.projects.list({ owner: A, status: 'active', limit: 2 })
      expect(first).toMatchObject({ object: 'list', first_id: 'proj_4', last_id: 'proj_2', has_more: true })
      expect(first.data.map(row => row.id)).toEqual(['proj_4', 'proj_2'])
      expect((await store.projects.list({ owner: A, status: 'active', limit: 2, after: 'proj_2' })).data.map(row => row.id)).toEqual(['proj_1'])
      expect((await store.projects.list({ owner: A })).data.map(row => row.id)).toEqual(['proj_4', 'proj_2', 'proj_1'])
      expect(await ids({ status: 'archived', limit: 20 })).toEqual(['proj_3'])
      expect(await ids({ status: 'all', limit: 20 })).toEqual(['proj_4', 'proj_3', 'proj_2', 'proj_1'])
      expect(await ids({ status: 'all', limit: 20, order: 'asc' })).toEqual(['proj_1', 'proj_2', 'proj_3', 'proj_4'])
      expect((await store.projects.list({ owner: B, limit: 20 })).data.map(row => row.id)).toEqual(['proj_b'])
    })

    it('counts sessions attached to a project', async () => {
      const store = await harness.fresh()
      await store.ensureOwner(A)
      await store.ensureOwner(B)
      await store.projects.create(A, project('proj_1', 'one'))
      await store.projects.create(A, project('proj_2', 'two'))
      await store.projects.create(B, project('proj_b', 'foreign'))
      await store.sessions.insert(sessionRow('sess_a1', A, { projectId: 'proj_1' }))
      await store.sessions.insert(sessionRow('sess_a2', A, { projectId: 'proj_1' }))
      await store.sessions.insert(sessionRow('sess_a3', A, { projectId: 'proj_2' }))
      await store.sessions.insert(sessionRow('sess_b1', B, { projectId: 'proj_b' }))
      expect(await store.projects.countSessions(A, 'proj_1')).toBe(2)
      expect(await store.projects.countSessions(A, 'proj_2')).toBe(1)
      expect(await store.projects.countSessions(A, 'proj_b')).toBe(0)
      expect(await store.projects.countSessions(B, 'proj_1')).toBe(0)
      expect(await store.projects.countSessions(A, 'proj_missing')).toBe(0)
    })

    it('filters sessions by projectId without dropping later pages', async () => {
      const store = await harness.fresh()
      await store.ensureOwner(A)
      await store.projects.create(A, project('proj_1', 'one'))
      await store.projects.create(A, project('proj_2', 'two'))
      const at = (minute: number) => new Date(Date.UTC(2026, 10, 8, 10, minute))
      await store.sessions.insert(sessionRow('sess_1', A, { projectId: 'proj_1', createdAt: at(1) }))
      await store.sessions.insert(sessionRow('sess_2', A, { createdAt: at(2) }))
      await store.sessions.insert(sessionRow('sess_3', A, { projectId: 'proj_1', createdAt: at(3) }))
      await store.sessions.insert(sessionRow('sess_4', A, { projectId: 'proj_2', createdAt: at(4) }))
      await store.sessions.insert(sessionRow('sess_5', A, { projectId: 'proj_1', createdAt: at(5) }))
      const ids = (rows: { data: SessionIndexRow[] }) => rows.data.map(row => row.id)
      expect(ids(await store.sessions.list({ owner: A, projectId: 'proj_1', limit: 20 }))).toEqual(['sess_5', 'sess_3', 'sess_1'])
      expect(ids(await store.sessions.list({ owner: A, projectId: null, limit: 20 }))).toEqual(['sess_2'])
      expect(ids(await store.sessions.list({ owner: A, limit: 20 }))).toEqual(['sess_5', 'sess_4', 'sess_3', 'sess_2', 'sess_1'])
      const page1 = await store.sessions.list({ owner: A, projectId: 'proj_1', limit: 2 })
      expect(ids(page1)).toEqual(['sess_5', 'sess_3'])
      expect(page1.nextCursor).not.toBeNull()
      const page2 = await store.sessions.list({ owner: A, projectId: 'proj_1', limit: 2, cursor: page1.nextCursor! })
      expect(ids(page2)).toEqual(['sess_1'])
      expect(page2.nextCursor).toBeNull()
    })
  })
})

const flow = (id: string, title = 'Flow'): Workflow => ({ id, title, graph: { nodes: [], edges: [] }, revision: 1, format: 1, created_at: 1, updated_at: 1 })

const flowRun = (id: string, overrides: Partial<WorkflowRunRecord> = {}): WorkflowRunRecord => ({
  id, workflow_id: 'wf_1', number: 1, trigger_node_id: null, source: 'manual', status: 'running', error: null,
  started_at: 1, ended_at: null, graph: { nodes: [], edges: [] }, revision: 1, from_node_id: null, input: null, idempotency_key: null,
  ...overrides,
})

const flowStep = (id: string, overrides: Partial<WorkflowStepRecord> = {}): WorkflowStepRecord => ({
  id, workflow_id: 'wf_1', run_id: 'wr_1', node_id: 'n1', attempt: 1, agent_id: null, session_id: null, status: 'approval',
  output: null, branch: null, error: null, started_at: 1, ended_at: null, input: null,
  ...overrides,
})

const flowVersion = (id: string, revision: number, kind: WorkflowVersionRecord['kind'] = 'auto'): WorkflowVersionRecord =>
  ({ id, workflow_id: 'wf_1', revision, kind, graph: { nodes: [], edges: [] }, created_at: revision })

describe.each(harnesses)('Operations store (%s)', (_name, harness) => {
  it('keeps settings by key with their sealed part', async () => {
    const store = await harness.fresh()
    expect(await store.opsSettings.get('logs')).toBeUndefined()
    await store.opsSettings.put('logs', { body: { level: 'info' }, sealed: null })
    await store.opsSettings.put('auto-delete:a_b', { body: { chat_days: 3 }, sealed: null })
    await store.opsSettings.put('logs', { body: { level: 'warn' }, sealed: 'x' })
    expect(await store.opsSettings.get('logs')).toEqual({ body: { level: 'warn' }, sealed: 'x' })
    expect((await store.opsSettings.list('auto-delete:')).map(row => row.key)).toEqual(['auto-delete:a_b'])
    expect((await store.databaseInfo()).name).not.toBe('')
  })

  it('offers chats not used since a date, but none that runs, waits or has no setup', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    const body = (metadata: Record<string, string>) => ({ agent: { model: 'm' }, metadata }) as unknown as NonNullable<SessionIndexRow['body']>
    const old = { createdAt: new Date(1_000_000) }
    await store.sessions.insert(sessionRow('sess_old', A, { ...old, body: body({ starred: 'true' }) }))
    await store.sessions.insert(sessionRow('sess_runs', A, { ...old, status: 'in_progress', body: body({}) }))
    await store.sessions.insert(sessionRow('sess_waits', A, { ...old, status: 'requires_action', body: body({}) }))
    await store.sessions.insert(sessionRow('sess_unknown', A, { ...old, body: null }))
    await store.sessions.insert(sessionRow('sess_new', A, { createdAt: new Date(5_000_000), body: body({}) }))
    await store.sessions.insert(sessionRow('sess_other', B, { ...old, body: body({}) }))
    expect(await store.sessions.unused(A, new Date(3_000_000))).toEqual([{ id: 'sess_old', metadata: { starred: 'true' } }])
  })
})

describe.each(harnesses)('Workflows store (%s)', (_name, harness) => {
  const open = async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    await store.workflows.create(A, flow('wf_1'))
    return store
  }

  it('keeps every workflow record within its owner', async () => {
    const store = await open()
    await store.workflowVersions.insert(A, flowVersion('wv_1', 1))
    await store.workflowRuns.insert(A, flowRun('wr_1'))
    await store.workflowSteps.insert(A, flowStep('ws_1'))
    expect(await store.allWorkflows()).toEqual([{ owner: A, workflow: flow('wf_1') }])
    expect(await store.workflows.get(B, 'wf_1')).toBeUndefined()
    expect(await store.workflowVersions.get(B, 'wf_1', 'wv_1')).toBeUndefined()
    expect(await store.workflowVersions.list(B, 'wf_1')).toEqual([])
    expect(await store.workflowRuns.get(B, 'wr_1')).toBeUndefined()
    expect(await store.workflowRuns.list(B, 'wf_1', { limit: 10 })).toEqual([])
    expect(await store.workflowSteps.get(B, 'ws_1')).toBeUndefined()
    expect(await store.workflowSteps.forRun(B, 'wr_1')).toEqual([])
    expect(await store.workflowSteps.transition(B, 'ws_1', ['approval'], { status: 'done' })).toBeUndefined()
    await store.deleteWorkflowData(B, 'wf_1')
    expect(await store.workflowRuns.get(A, 'wr_1')).toEqual(flowRun('wr_1'))
    await store.deleteWorkflowData(A, 'wf_1')
    expect(await store.workflowVersions.list(A, 'wf_1')).toEqual([])
    expect(await store.workflowRuns.get(A, 'wr_1')).toBeUndefined()
    expect(await store.workflowSteps.get(A, 'ws_1')).toBeUndefined()
  })

  it('creates one run per idempotency key, even for concurrent starts', async () => {
    const store = await open()
    const [one, two] = await Promise.all([
      store.workflowRuns.insert(A, flowRun('wr_1', { idempotency_key: 'k' })),
      store.workflowRuns.insert(A, flowRun('wr_2', { idempotency_key: 'k', number: 2 })),
    ])
    expect([one.created, two.created].filter(Boolean)).toHaveLength(1)
    expect(one.run.id).toBe(two.run.id)
    expect((await store.workflowRuns.list(A, 'wf_1', { limit: 10 }))).toHaveLength(1)
  })

  it('lists runs newest first, pages before a run, and finds the unfinished ones', async () => {
    const store = await open()
    await store.workflowRuns.insert(A, flowRun('wr_1', { status: 'done', source: 'schedule', trigger_node_id: 't1' }))
    await store.workflowRuns.insert(A, flowRun('wr_2', { number: 2 }))
    expect((await store.workflowRuns.list(A, 'wf_1', { limit: 10 })).map(run => run.id)).toEqual(['wr_2', 'wr_1'])
    expect((await store.workflowRuns.list(A, 'wf_1', { limit: 10, before: 'wr_2' })).map(run => run.id)).toEqual(['wr_1'])
    expect((await store.workflowRuns.active()).map(({ run }) => run.id)).toEqual(['wr_2'])
    expect((await store.workflowRuns.lastScheduled(A, 'wf_1', 't1'))?.id).toBe('wr_1')
    await store.workflowRuns.update(A, flowRun('wr_2', { number: 2, status: 'stopped' }))
    expect(await store.workflowRuns.active()).toEqual([])
  })

  it('deletes finished runs older than a date, never an unfinished one or the last scheduled one of a trigger', async () => {
    const store = await open()
    await store.workflowRuns.insert(A, flowRun('wr_done', { status: 'done' }))
    await store.workflowRuns.insert(A, flowRun('wr_waits', { number: 2, status: 'approval' }))
    await store.workflowRuns.insert(A, flowRun('wr_s1', { number: 3, status: 'done', source: 'schedule', trigger_node_id: 't1' }))
    await store.workflowRuns.insert(A, flowRun('wr_s2', { number: 4, status: 'done', source: 'schedule', trigger_node_id: 't1' }))
    await store.workflowSteps.insert(A, flowStep('ws_1', { run_id: 'wr_done' }))
    expect(await store.workflowRuns.countFinished(A, new Date(500_000))).toBe(0)
    const before = new Date(Date.now() + 60_000)
    expect(await store.workflowRuns.countFinished(B, before)).toBe(0)
    expect(await store.workflowRuns.countFinished(A, before)).toBe(2)
    expect(await store.workflowRuns.deleteFinished(A, before)).toBe(2)
    expect((await store.workflowRuns.list(A, 'wf_1', { limit: 10 })).map(run => run.id).sort()).toEqual(['wr_s2', 'wr_waits'])
    expect(await store.workflowSteps.get(A, 'ws_1')).toBeUndefined()
  })

  it('lets only one transition leave a step status', async () => {
    const store = await open()
    await store.workflowSteps.insert(A, flowStep('ws_1'))
    const results = await Promise.all([
      store.workflowSteps.transition(A, 'ws_1', ['approval'], { status: 'done' }),
      store.workflowSteps.transition(A, 'ws_1', ['approval'], { status: 'failed', error: 'declined by owner' }),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(await store.workflowSteps.get(A, 'ws_1')).toEqual(results.find(Boolean))
  })

  it('prunes automatic versions before kept ones', async () => {
    const store = await open()
    await store.workflowVersions.insert(A, flowVersion('wv_1', 1, 'restore'))
    await store.workflowVersions.insert(A, flowVersion('wv_2', 2))
    await store.workflowVersions.insert(A, flowVersion('wv_3', 3))
    await store.workflowVersions.prune(A, 'wf_1', 2)
    expect((await store.workflowVersions.list(A, 'wf_1')).map(version => version.id)).toEqual(['wv_3', 'wv_1'])
  })
})

describe('Postgres migrations', () => {
  it('migrations apply from empty', async () => {
    const url = await postgres!.createDatabase('empty')
    expect(await migrate(url)).toEqual({ applied: ['0001-initial.sql', '0002-session-config.sql', '0003-files.sql', '0004-skills.sql', '0005-projects.sql', '0006-owner-secrets.sql', '0007-library-sources.sql', '0008-app-tools.sql', '0009-external-runs.sql', '0010-agent-memory.sql', '0011-agent-note-replaces.sql', '0012-skill-learning-updates.sql', '0013-learning-recall-curator.sql', '0014-learning-ledger.sql', '0015-bots.sql', '0016-rooms.sql', '0017-channels.sql', '0018-channel-configs.sql', '0019-bot-departments.sql', '0020-vault-meta.sql', '0021-usage-and-problems.sql', '0022-notifications.sql', '0023-published-sites.sql', '0024-replays.sql', '0025-agentry-presets.sql', '0026-mcp-servers.sql', '0027-published-sites-vercel.sql', '0028-kanban.sql', '0029-workflows.sql', '0030-usage-workflow.sql', '0031-app-edits.sql', '0032-published-app.sql', '0033-app-edit-doc.sql', '0034-app-edit-sheet.sql', '0035-skill-project-scope.sql', '0036-model-kinds.sql', '0037-app-edit-deck.sql', '0038-addons.sql', '0039-sandbox-services.sql', '0040-ops-settings.sql', '0041-problem-learning.sql', '0042-published-domains.sql'] })
    expect(await migrate(url)).toEqual({ applied: [] })
  })

  it('migrations are idempotent under concurrent start', async () => {
    const url = await postgres!.createDatabase('concurrent')
    const results = await Promise.all([migrate(url), migrate(url)])
    expect(results.flatMap(result => result.applied)).toEqual(['0001-initial.sql', '0002-session-config.sql', '0003-files.sql', '0004-skills.sql', '0005-projects.sql', '0006-owner-secrets.sql', '0007-library-sources.sql', '0008-app-tools.sql', '0009-external-runs.sql', '0010-agent-memory.sql', '0011-agent-note-replaces.sql', '0012-skill-learning-updates.sql', '0013-learning-recall-curator.sql', '0014-learning-ledger.sql', '0015-bots.sql', '0016-rooms.sql', '0017-channels.sql', '0018-channel-configs.sql', '0019-bot-departments.sql', '0020-vault-meta.sql', '0021-usage-and-problems.sql', '0022-notifications.sql', '0023-published-sites.sql', '0024-replays.sql', '0025-agentry-presets.sql', '0026-mcp-servers.sql', '0027-published-sites-vercel.sql', '0028-kanban.sql', '0029-workflows.sql', '0030-usage-workflow.sql', '0031-app-edits.sql', '0032-published-app.sql', '0033-app-edit-doc.sql', '0034-app-edit-sheet.sql', '0035-skill-project-scope.sql', '0036-model-kinds.sql', '0037-app-edit-deck.sql', '0038-addons.sql', '0039-sandbox-services.sql', '0040-ops-settings.sql', '0041-problem-learning.sql', '0042-published-domains.sql'])
    const client = new pg.Client({ connectionString: url })
    await client.connect()
    try {
      const rows = await client.query<{ name: string }>('select name from schema_migrations')
      expect(rows.rows.map(row => row.name)).toEqual(['0001-initial.sql', '0002-session-config.sql', '0003-files.sql', '0004-skills.sql', '0005-projects.sql', '0006-owner-secrets.sql', '0007-library-sources.sql', '0008-app-tools.sql', '0009-external-runs.sql', '0010-agent-memory.sql', '0011-agent-note-replaces.sql', '0012-skill-learning-updates.sql', '0013-learning-recall-curator.sql', '0014-learning-ledger.sql', '0015-bots.sql', '0016-rooms.sql', '0017-channels.sql', '0018-channel-configs.sql', '0019-bot-departments.sql', '0020-vault-meta.sql', '0021-usage-and-problems.sql', '0022-notifications.sql', '0023-published-sites.sql', '0024-replays.sql', '0025-agentry-presets.sql', '0026-mcp-servers.sql', '0027-published-sites-vercel.sql', '0028-kanban.sql', '0029-workflows.sql', '0030-usage-workflow.sql', '0031-app-edits.sql', '0032-published-app.sql', '0033-app-edit-doc.sql', '0034-app-edit-sheet.sql', '0035-skill-project-scope.sql', '0036-model-kinds.sql', '0037-app-edit-deck.sql', '0038-addons.sql', '0039-sandbox-services.sql', '0040-ops-settings.sql', '0041-problem-learning.sql', '0042-published-domains.sql'])
    } finally {
      await client.end()
    }
  })

  it('creates the spec tables and indexes', async () => {
    const client = new pg.Client({ connectionString: await contractUrl() })
    await client.connect()
    try {
      const tables = await client.query<{ table_name: string }>(
        "select table_name from information_schema.tables where table_schema = 'public' and table_name not like 'chat\\_state\\_%' order by table_name",
      )
      expect(tables.rows.map(row => row.table_name)).toEqual([
        'addons', 'admin_audit', 'agent_notes', 'agentry_presets', 'agents', 'app_edits', 'app_tools', 'bot_departments', 'bot_profiles', 'channel_bindings', 'channel_configs', 'channel_pairing_codes', 'environment_templates', 'environments', 'external_runs', 'files', 'kanban_cards', 'learning_audit', 'learning_curator', 'learning_reviews', 'learning_session_docs', 'learning_state', 'library_sources', 'mcp_servers', 'model_kinds', 'notification_settings', 'ops_settings', 'owner_secrets', 'owners', 'problems', 'projects', 'published_sites', 'replays', 'room_messages', 'room_queue', 'rooms', 'sandbox_services', 'schema_migrations', 'sessions', 'skill_versions', 'skills', 'usage_events', 'usage_prices', 'usage_settings', 'workflow_deliveries', 'workflow_runs', 'workflow_steps', 'workflow_versions', 'workflows',
      ])
      const indexes = await client.query<{ indexdef: string }>(
        "select indexdef from pg_indexes where schemaname = 'public' and indexname like '%\\_idx' and indexname not similar to '(bot|channel|room|chat)%' order by indexname",
      )
      expect(indexes.rows.map(row => row.indexdef.replace(/^.* USING btree /u, ''))).toEqual([
        '(owner_id, created_at)',
        '(owner_id, agent_id, created_at DESC)',
        '(owner_id, created_at)',
        '(owner_id, created_at DESC)',
        '(owner_id, created_at DESC)',
        '(owner_id, created_at DESC)',
        '(owner_id, created_at DESC)',
        '(session_id, created_at)',
        '(owner_id, session_id, attachment_id)',
        '(owner_id, status, created_at)',
        '(owner_id, created_at)',
        '(owner_id, agent_id, at)',
        '(owner_id, at)',
        '(owner_id, agent_id, session_id, seq)',
        'CREATE INDEX learning_session_docs_tsv_idx ON public.learning_session_docs USING gin (tsv)',
        '(owner_id, created_at DESC)',
        '(owner_id, created_at)',
        '(owner_id, kind, key) WHERE ((dismissed_at IS NULL) AND (resolved_at IS NULL))',
        '(owner_id, created_at DESC)',
        '(owner_id, created_at DESC)',
        '(owner_id, status, pinned, created_at DESC)',
        '(destination, site_ref)',
        '(owner_id, bot_id, started_at DESC)',
        '(owner_id, created_at DESC)',
        '(owner_id, project_id, created_at DESC)',
        '(owner_id, updated_at)',
        '(status)',
        '(owner_id, skill_id, version)',
        '(owner_id, project_id)',
        '(owner_id, scope, agent_id)',
        '(status, updated_at)',
        '(owner_id, at)',
        '(owner_id, workflow_id, idempotency_key) WHERE (idempotency_key IS NOT NULL)',
        '(status)',
        '(owner_id, workflow_id, created_at DESC)',
        '(run_id, created_at)',
        '(owner_id, workflow_id)',
        '(workflow_id, created_at DESC)',
        '(owner_id, created_at DESC)',
      ])
    } finally {
      await client.end()
    }
  })

  it('rejects calls after close', async () => {
    const url = await postgres!.createDatabase('closed')
    await migrate(url)
    const store = await openPostgresStore(url)
    await store.close()
    await expect(store.ensureOwner(A)).rejects.toThrow()
  })
})

describe('guardStore', () => {
  it('turns an ownersOf failure into StoreUnavailableError', async () => {
    const store = new MemoryStore()
    store.sessions.ownersOf = () => Promise.reject(new Error('connection refused'))
    await expect(guardStore(store).sessions.ownersOf(['sess_1'])).rejects.toBeInstanceOf(StoreUnavailableError)
  })
})

/** A skill row for owner `owner`; `name` must be unique per owner. */
function skillRow(owner: OwnerId, name: string, extra: Partial<SkillRow> = {}): SkillRow {
  return {
    id: `skill_${name.replaceAll('-', '').padEnd(32, '0').slice(0, 32)}`,
    owner, scope: 'library', agent_id: null, project_id: null, name, description: `${name} skill`, source: 'upload', origin: null,
    content_hash: 'h', has_scripts: false, status: 'active', source_session_id: null, used_count: 0, locked: false, pinned: false, lifecycle: 'active', last_used_at: null, created_at: 1_000, updated_at: 1_000, ...extra,
  }
}

describe.each(harnesses)('Owner secret store (%s)', (_name, harness) => {
  it('put, get, replace and delete, scoped to the owner', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    const first = await store.secrets.put(A, 'composio', { sealed: 's1', last4: '1111' })
    expect(first).toMatchObject({ sealed: 's1', last4: '1111' })
    expect(await store.secrets.get(A, 'composio')).toEqual(first)
    const second = await store.secrets.put(A, 'composio', { sealed: 's2', last4: '2222' })
    expect(second).toMatchObject({ sealed: 's2', last4: '2222', created_at: first.created_at })
    expect(second.updated_at).toBeGreaterThanOrEqual(first.updated_at)
    expect(await store.secrets.get(B, 'composio')).toBeUndefined()
    expect(await store.secrets.get(A, 'openai')).toBeUndefined()
    expect(await store.secrets.delete(B, 'composio')).toBe(false)
    expect(await store.secrets.delete(A, 'composio')).toBe(true)
    expect(await store.secrets.delete(A, 'composio')).toBe(false)
    expect(await store.secrets.get(A, 'composio')).toBeUndefined()
  })
})

describe.each(harnesses)('Skill store (%s)', (_name, harness) => {
  it('insert then get round-trips every field', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    const row = skillRow(A, 'alpha', { scope: 'agent', agent_id: 'agent_x', source: 'github', origin: { repo: 'o/r', path: 'skills/alpha', ref: 'main', commit: 'abc' }, has_scripts: true, status: 'pending_review' })
    await store.skills.insert(row)
    expect(await store.skills.get(row.id, A)).toEqual(row)
  })

  it('owner isolation', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    const row = skillRow(A, 'beta')
    await store.skills.insert(row)
    expect(await store.skills.get(row.id, B)).toBeUndefined()
    expect(await store.skills.list(B)).toEqual([])
    expect(await store.skills.update(row.id, B, { description: 'x' })).toBeUndefined()
    expect(await store.skills.delete(row.id, B)).toBeUndefined()
  })

  it('list filters by scope, agent and status', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.skills.insert(skillRow(A, 'lib-one'))
    await store.skills.insert(skillRow(A, 'priv-one', { scope: 'agent', agent_id: 'agent_1' }))
    await store.skills.insert(skillRow(A, 'priv-two', { scope: 'agent', agent_id: 'agent_2', status: 'pending_review' }))
    expect((await store.skills.list(A, { scope: 'library' })).map(r => r.name)).toEqual(['lib-one'])
    expect((await store.skills.list(A, { agentId: 'agent_1' })).map(r => r.name)).toEqual(['priv-one'])
    expect((await store.skills.list(A, { status: 'pending_review' })).map(r => r.name)).toEqual(['priv-two'])
    expect((await store.skills.list(A)).map(r => r.name).sort()).toEqual(['lib-one', 'priv-one', 'priv-two'])
  })

  it('update patches fields; delete returns the row', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    const row = skillRow(A, 'gamma', { status: 'pending_review' })
    await store.skills.insert(row)
    const updated = await store.skills.update(row.id, A, { status: 'active', description: 'new', updated_at: 2_000 })
    expect(updated).toEqual({ ...row, status: 'active', description: 'new', updated_at: 2_000 })
    expect(await store.skills.delete(row.id, A)).toEqual(updated)
    expect(await store.skills.get(row.id, A)).toBeUndefined()
  })

  it('a concurrent duplicate name: one insert wins, the other is SkillNameTakenError', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    const results = await Promise.allSettled([
      store.skills.insert(skillRow(A, 'dup', { id: 'skill_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1' })),
      store.skills.insert(skillRow(A, 'dup', { id: 'skill_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2' })),
    ])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find(r => r.status === 'rejected')
    expect(rejected?.status === 'rejected' && rejected.reason).toBeInstanceOf(SkillNameTakenError)
  })

  it('deleteStagedBefore removes only old pending rows, across owners', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    await store.skills.insert(skillRow(A, 'old-pending', { status: 'pending_review', updated_at: 100 }))
    await store.skills.insert(skillRow(B, 'old-pending-b', { status: 'pending_review', updated_at: 100 }))
    await store.skills.insert(skillRow(A, 'new-pending', { status: 'pending_review', updated_at: 5_000 }))
    await store.skills.insert(skillRow(A, 'old-active', { status: 'active', updated_at: 100 }))
    const removed = await store.skills.deleteStagedBefore(1_000)
    expect(removed.map(r => r.name).sort()).toEqual(['old-pending', 'old-pending-b'])
    expect((await store.skills.list(A)).map(r => r.name).sort()).toEqual(['new-pending', 'old-active'])
  })

  it('deleteStagedBefore gives chat-sourced pending rows their own, later cutoff', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.skills.insert(skillRow(A, 'old-upload', { status: 'pending_review', updated_at: 100 }))
    await store.skills.insert(skillRow(A, 'learned-recent', { status: 'pending_review', source: 'chat', updated_at: 600 }))
    await store.skills.insert(skillRow(A, 'learned-ancient', { status: 'pending_review', source: 'chat', updated_at: 100 }))
    const removed = await store.skills.deleteStagedBefore(1_000, 500)
    expect(removed.map(r => r.name).sort()).toEqual(['learned-ancient', 'old-upload'])
    expect((await store.skills.list(A)).map(r => r.name)).toEqual(['learned-recent'])
  })

  it('keeps append-only skill versions, scoped to the owner and removed with the skill', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    const skill = skillRow(A, 'versioned', { source: 'chat', status: 'active' })
    await store.skills.insert(skill)
    const first = { id: 'ver_1', owner: A, skill_id: skill.id, version: 1, body: '# First\n\n- Step one', description: 'first', source: 'learned' as const, created_at: 1_100 }
    const second = { id: 'ver_2', owner: A, skill_id: skill.id, version: 2, body: '# Second\n\n- Step one', description: 'second', source: 'edited' as const, created_at: 1_200 }
    await store.skillVersions.insert(first)
    await store.skillVersions.insert(second)
    expect(await store.skillVersions.get(A, skill.id, 1)).toEqual(first)
    expect(await store.skillVersions.get(B, skill.id, 1)).toBeUndefined()
    expect(await store.skillVersions.list(A, skill.id)).toEqual([first, second])
    expect(await store.skillVersions.list(B, skill.id)).toEqual([])
    expect(await store.skills.delete(skill.id, A)).toEqual(skill)
    expect(await store.skillVersions.list(A, skill.id)).toEqual([])
  })
})

/** A note row for owner `owner` on `agentId`. */
function noteRow(owner: OwnerId, agentId: string, n: number, extra: Partial<AgentNoteRow> = {}): AgentNoteRow {
  return {
    id: `note_${String(n).padStart(32, '0')}`, owner, agent_id: agentId, kind: 'user', content: `note ${String(n)}`, status: 'pending_review',
    source_session_id: null, replaces: null, created_at: 1_000 + n, updated_at: 1_000 + n, ...extra,
  }
}

describe.each(harnesses)('Agent note store (%s)', (_name, harness) => {
  async function withAgent(store: Store, owner: OwnerId, id = 'agent_1'): Promise<void> {
    await store.ensureOwner(owner)
    await store.agents.create(owner, { ...materializeAgent({ model: 'm' }), id })
  }

  it('round-trips a note and lists newest first with a status filter', async () => {
    const store = await harness.fresh()
    await withAgent(store, A)
    await store.agentNotes.insert(noteRow(A, 'agent_1', 1, { source_session_id: 'sess_1' }))
    await store.agentNotes.insert(noteRow(A, 'agent_1', 2, { status: 'active', kind: 'work' }))
    expect(await store.agentNotes.get(A, 'agent_1', noteRow(A, 'agent_1', 1).id)).toEqual(noteRow(A, 'agent_1', 1, { source_session_id: 'sess_1' }))
    expect((await store.agentNotes.list(A, 'agent_1')).map(n => n.content)).toEqual(['note 2', 'note 1'])
    expect((await store.agentNotes.list(A, 'agent_1', { status: 'active' })).map(n => n.content)).toEqual(['note 2'])
  })

  it('updates, deletes and counts pending per agent', async () => {
    const store = await harness.fresh()
    await withAgent(store, A)
    await withAgent(store, A, 'agent_2')
    await store.agentNotes.insert(noteRow(A, 'agent_1', 1))
    await store.agentNotes.insert(noteRow(A, 'agent_1', 2))
    await store.agentNotes.insert(noteRow(A, 'agent_2', 3))
    expect(await store.agentNotes.pendingByAgent(A)).toEqual({ agent_1: 2, agent_2: 1 })
    const updated = await store.agentNotes.update(A, 'agent_1', noteRow(A, 'agent_1', 1).id, { status: 'active', content: 'edited', updated_at: 5_000 })
    expect(updated).toMatchObject({ status: 'active', content: 'edited', updated_at: 5_000 })
    expect(await store.agentNotes.pendingByAgent(A)).toEqual({ agent_1: 1, agent_2: 1 })
    expect(await store.agentNotes.delete(A, 'agent_1', noteRow(A, 'agent_1', 1).id)).toBe(true)
    expect(await store.agentNotes.delete(A, 'agent_1', noteRow(A, 'agent_1', 1).id)).toBe(false)
    expect(await store.agentNotes.deleteAll(A, 'agent_1')).toBe(1)
    expect((await store.agentNotes.list(A, 'agent_2')).length).toBe(1)
  })

  it('never shows or changes another owner\'s notes', async () => {
    const store = await harness.fresh()
    await withAgent(store, A)
    await store.ensureOwner(B)
    const row = noteRow(A, 'agent_1', 1)
    await store.agentNotes.insert(row)
    expect(await store.agentNotes.get(B, 'agent_1', row.id)).toBeUndefined()
    expect(await store.agentNotes.list(B, 'agent_1')).toEqual([])
    expect(await store.agentNotes.update(B, 'agent_1', row.id, { content: 'x' })).toBeUndefined()
    expect(await store.agentNotes.delete(B, 'agent_1', row.id)).toBe(false)
    expect(await store.agentNotes.deleteAll(B, 'agent_1')).toBe(0)
    expect(await store.agentNotes.pendingByAgent(B)).toEqual({})
    expect(await store.agentNotes.get(A, 'agent_1', row.id)).toEqual(row)
  })

  it('deleting the agent deletes its notes', async () => {
    const store = await harness.fresh()
    await withAgent(store, A)
    await store.agentNotes.insert(noteRow(A, 'agent_1', 1))
    await store.agents.delete(A, 'agent_1')
    expect(await store.agentNotes.list(A, 'agent_1')).toEqual([])
  })

  it('moves a skill to the library and counts its use', async () => {
    const store = await harness.fresh()
    await withAgent(store, A)
    const row = skillRow(A, 'learned', { scope: 'agent', agent_id: 'agent_1', source: 'chat', source_session_id: 'sess_9', status: 'pending_review' })
    await store.skills.insert(row)
    expect(await store.skills.get(row.id, A)).toEqual(row)
    const moved = await store.skills.update(row.id, A, { scope: 'library', agent_id: null, status: 'active' })
    expect(moved).toMatchObject({ scope: 'library', agent_id: null, source_session_id: 'sess_9' })
    expect(await store.skills.countUse(row.id, A)).toBe(true)
    expect((await store.skills.get(row.id, A))?.used_count).toBe(1)
    expect(await store.skills.countUse(row.id, B)).toBe(false)
  })
})

describe.each(harnesses)('Learning recall and curator store (%s)', (_name, harness) => {
  it('searches one best message per chat, ranked, and never across owners or agents', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    const data = store.learningData
    await data.indexMessages(A, 'agent_1', 'sess_1', [{ role: 'user', text: 'How do I deploy the staging server with docker compose?' }, { role: 'assistant', text: 'Run docker compose up on the staging host.' }])
    await data.indexMessages(A, 'agent_1', 'sess_2', [{ role: 'user', text: 'Plan my garden for spring' }, { role: 'assistant', text: 'Deploy tomatoes in April.' }])
    await data.indexMessages(A, 'agent_2', 'sess_3', [{ role: 'user', text: 'docker compose deploy for another agent' }])
    await data.indexMessages(B, 'agent_1', 'sess_4', [{ role: 'user', text: 'docker compose deploy for another owner' }])

    // All words first; only when nothing matches, any word.
    expect((await data.searchSessions(A, 'agent_1', 'deploy docker compose', 5)).map(row => row.session_id)).toEqual(['sess_1'])
    expect((await data.searchSessions(A, 'agent_1', 'zebra deploy', 5)).map(row => row.session_id).sort()).toEqual(['sess_1', 'sess_2'])
    expect(await data.searchSessions(A, 'agent_1', 'docker compose', 5, 'sess_1')).toEqual([])
    expect(await data.searchSessions(B, 'agent_2', 'docker', 5)).toEqual([])
    expect(await data.searchWithin(B, 'agent_1', 'sess_1', 'docker', 5)).toEqual([])
    expect(await data.window(B, 'agent_1', 'sess_1', 1, 2)).toEqual([])
    expect((await data.edge(A, 'agent_1', 'sess_1', 'tail', 1)).rows.map(row => row.role)).toEqual(['assistant'])
    expect((await data.headers(A, 'agent_1', ['sess_1'])).get('sess_1')?.title).toContain('deploy the staging server')
  })

  it('keeps curator state per agent and drops the index with the agent or the chat', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.learningData.putCurator(A, 'agent_1', { last_run_at: 1_700_000_000, proposals: 2 })
    expect(await store.learningData.getCurator(A, 'agent_1')).toEqual({ last_run_at: 1_700_000_000, proposals: 2 })
    expect(await store.learningData.getCurator(A, 'agent_2')).toEqual({ last_run_at: null, proposals: 0 })
    await store.learningData.indexMessages(A, 'agent_1', 'sess_1', [{ role: 'user', text: 'remember the staging deploy' }])
    await store.learningData.deleteSession(A, 'sess_1')
    expect(await store.learningData.searchSessions(A, 'agent_1', 'staging', 5)).toEqual([])
    await store.learningData.indexMessages(A, 'agent_1', 'sess_2', [{ role: 'user', text: 'remember the staging deploy' }])
    await store.learningData.deleteAgent(A, 'agent_1')
    expect(await store.learningData.searchSessions(A, 'agent_1', 'staging', 5)).toEqual([])
    expect(await store.learningData.getCurator(A, 'agent_1')).toEqual({ last_run_at: null, proposals: 0 })
  })

  it('stamps last_used_at on use, wakes a stale skill and leaves an archived one archived', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    const stale = skillRow(A, 'stale-one', { lifecycle: 'stale' })
    const archived = skillRow(A, 'old-one', { lifecycle: 'archived' })
    await store.skills.insert(stale)
    await store.skills.insert(archived)
    await store.skills.countUse(stale.id, A, 5_000)
    await store.skills.countUse(archived.id, A, 5_000)
    expect(await store.skills.get(stale.id, A)).toMatchObject({ lifecycle: 'active', last_used_at: 5_000, used_count: 1 })
    expect(await store.skills.get(archived.id, A)).toMatchObject({ lifecycle: 'archived', last_used_at: 5_000 })
  })
})

describe.each(harnesses)('Learning ledger store (%s)', (_name, harness) => {
  it('mutates a document in one step and never crosses owners or agents', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    const ledger = store.learningLedger
    expect(await ledger.getState(A, 'agent_1', 'counters', '')).toBeUndefined()
    await Promise.all([1, 2, 3].map(() => ledger.mutateState(A, 'agent_1', 'counters', '', cur => ({ n: ((cur as { n?: number } | undefined)?.n ?? 0) + 1 }))))
    expect(await ledger.getState(A, 'agent_1', 'counters', '')).toEqual({ n: 3 })
    expect(await ledger.getState(A, 'agent_2', 'counters', '')).toBeUndefined()
    expect(await ledger.getState(B, 'agent_1', 'counters', '')).toBeUndefined()
    await ledger.mutateState(A, 'agent_1', 'proposal', 'p1', () => ({ id: 'p1' }))
    expect(await ledger.listState(A, 'agent_1', 'proposal')).toEqual([{ id: 'p1' }])
    expect(await ledger.listState(B, 'agent_1', 'proposal')).toEqual([])
    const at = Math.floor(Date.now() / 1000)
    await ledger.recordReview(A, 'agent_1', { at, input_tokens: 4, output_tokens: 6, outcome: 'decision' })
    await ledger.appendAudit(A, 'agent_1', { at, action: 'x', detail: { a: 1 } })
    expect(await ledger.reviewTotals(A, at - 10, at - 100)).toEqual({ day_reviews: 1, month_reviews: 1, month_tokens: 10 })
    expect(await ledger.reviewTotals(B, at - 10, at - 100)).toEqual({ day_reviews: 0, month_reviews: 0, month_tokens: 0 })
    await ledger.deleteAgent(A, 'agent_1')
    expect(await ledger.getState(A, 'agent_1', 'counters', '')).toBeUndefined()
    expect((await ledger.reviewTotals(A, at - 10, at - 100)).month_reviews).toBe(0)
  })
})

describe.each(harnesses)('Usage and problems store (%s)', (_name, harness) => {
  const event = (turn: string, over: Record<string, unknown> = {}) => ({
    id: `usage_s1_${turn}`, owner: A, at: 1_000, sessionId: 's1', turnId: turn, agentId: 'agent_1', botId: null, model: 'm1', provider: 'p1',
    inputTokens: 10, cachedTokens: 0, outputTokens: 5, reasoningTokens: 0, costUsd: 1.5, source: 'chat' as const, ...over,
  })

  it('records a turn once, sums priced spend by scope and owner, and prunes', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    expect(await store.usage.record(event('t1'))).toBe(true)
    expect(await store.usage.record(event('t1'))).toBe(false)
    await store.usage.record(event('t2', { botId: 'bot_1', costUsd: null }))
    await store.usage.record(event('t3', { at: 500, agentId: 'agent_2', costUsd: 2 }))
    expect(await store.usage.spend(A, 0)).toBe(3.5)
    expect(await store.usage.spend(A, 900)).toBe(1.5)
    expect(await store.usage.spend(A, 0, { agentId: 'agent_2' })).toBe(2)
    expect(await store.usage.spend(B, 0)).toBe(0)
    expect((await store.usage.list(A, 0, 2_000)).map(row => row.turnId)).toEqual(['t3', 't1', 't2'])
    expect(await store.usage.models(A)).toEqual([{ model: 'm1', provider: 'p1' }])
    expect(await store.usage.prune(900)).toBe(1)
    // A workflow's model step is billed with no chat behind it.
    expect(await store.usage.record(event('ws_1', { sessionId: 'workflow:wf_1', source: 'workflow', costUsd: 0 }))).toBe(true)
  })

  it('keeps limits and prices per owner', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    expect((await store.usage.getSettings(A)).limits.daily_usd).toBeNull()
    await store.usage.putSettings(A, { limits: { daily_usd: 5, monthly_usd: null, per_bot: {}, per_agent: { agent_1: { daily_usd: 1 } }, warn_at: 0.5 }, warned: { 'daily:2026-12-05': true } })
    expect((await store.usage.getSettings(A)).limits).toMatchObject({ daily_usd: 5, warn_at: 0.5, per_agent: { agent_1: { daily_usd: 1 } } })
    expect((await store.usage.getSettings(B)).warned).toEqual({})
    await store.usage.putPrice(A, { model: 'm1', provider: 'p1', input: 1, output: 2, cachedInput: null })
    expect(await store.usage.listPrices(A)).toEqual([{ model: 'm1', provider: 'p1', input: 1, output: 2, cachedInput: null }])
    expect(await store.usage.listPrices(B)).toEqual([])
    await store.usage.deletePrice(A, 'm1')
    expect(await store.usage.listPrices(A)).toEqual([])
  })

  it('keeps one open problem per kind and key, and closes it by dismiss or resolve', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    const first = await store.problems.upsertOpen(A, { kind: 'turn_failed', key: 's1', title: 'one', detail: '', sessionId: 's1' }, 100)
    const again = await store.problems.upsertOpen(A, { kind: 'turn_failed', key: 's1', title: 'two', detail: 'd' }, 200)
    expect(again.id).toBe(first.id)
    expect(again).toMatchObject({ title: 'two', createdAt: 100, sessionId: 's1' })
    expect(await store.problems.list(B, 'open')).toEqual([])
    expect(await store.problems.dismiss(B, first.id, 300)).toBeUndefined()
    expect((await store.problems.dismiss(A, first.id, 300))?.dismissedAt).toBe(300)
    expect(await store.problems.list(A, 'open')).toEqual([])
    const next = await store.problems.upsertOpen(A, { kind: 'turn_failed', key: 's1', title: 'three', detail: '' }, 400)
    expect(next.id).not.toBe(first.id)
    expect(await store.problems.resolve(A, { kinds: ['turn_failed'], sessionId: 'nope' }, 500)).toBe(0)
    expect(await store.problems.resolve(A, { kinds: ['turn_failed'], key: 's1' }, 500)).toBe(1)
    expect((await store.problems.list(A, 'all')).map(row => row.title)).toEqual(['three', 'one'].map(title => title === 'one' ? 'two' : title))
  })
})

describe.each(harnesses)('Model kinds store (%s)', (_name, harness) => {
  it('keeps the models that are not chat models, and forgets them', async () => {
    const store = await harness.fresh()
    expect(await store.modelKinds.all()).toEqual({})
    await store.modelKinds.set({ 'typesafe/jev-1.13': 'decision', 'embed-1': 'embedding', 'chat-1': 'chat' })
    expect(await store.modelKinds.all()).toEqual({ 'typesafe/jev-1.13': 'decision', 'embed-1': 'embedding' })
    await store.modelKinds.set({ 'embed-1': 'chat' })
    await store.modelKinds.forget(['typesafe/jev-1.13'])
    expect(await store.modelKinds.all()).toEqual({})
  })
})

describe.each(harnesses)('Notifications, published sites and replays store (%s)', (_name, harness) => {
  it('keeps notification settings per owner', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    expect(await store.notifications.get(A)).toBeUndefined()
    await store.notifications.put(A, { kinds: { usage: false }, quiet_hours: { start: '22:00', end: '07:00', tz: 'UTC' }, destinations: { chb_1: false }, tasks: { sch_1: true } })
    expect(await store.notifications.get(A)).toEqual({ kinds: { usage: false }, quiet_hours: { start: '22:00', end: '07:00', tz: 'UTC' }, destinations: { chb_1: false }, tasks: { sch_1: true } })
    expect(await store.notifications.get(B)).toBeUndefined()
  })

  it('stores a published site once per owner, destination and name, and finds an Agentry link by slug', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    const row = { id: 'pub_1', owner: A, name: 'demo', destination: 'agentry' as const, url: 'https://x.example/p/demo-1/', siteRef: 'demo-1', files: 3, sizeBytes: 300, createdAt: 100, updatedAt: 100, sessionId: 's1', agentId: 'agent_1', botId: null, appId: 'app_a', domain: 'shop.example.com', domainProof: 'agentry-1', domainLiveAt: 120 }
    await store.published.put(row)
    await store.published.put({ ...row, files: 4, updatedAt: 200 })
    expect(await store.published.list(A)).toEqual([{ ...row, files: 4, updatedAt: 200 }])
    expect(await store.published.findByName(A, 'demo', 'agentry')).toMatchObject({ id: 'pub_1' })
    expect(await store.published.findByName(A, 'demo', 'netlify')).toBeUndefined()
    expect(await store.published.findBySlug('demo-1')).toMatchObject({ id: 'pub_1' })
    expect(await store.published.get(B, 'pub_1')).toBeUndefined()
    expect(await store.published.delete(B, 'pub_1')).toBe(false)
    expect(await store.published.delete(A, 'pub_1')).toBe(true)
    expect(await store.published.list(A)).toEqual([])
  })

  it('keeps the newest edit of an app per chat, owner-scoped', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    await store.sessions.insert(sessionRow('sess_e', A))
    const edit = { owner: A, sessionId: 'sess_e', appId: 'app_1', title: 'Deck', kind: 'slides' as const, html: '<p>1</p>', createdAtMs: 1_700_000_000_123 }
    await store.appEdits.put(edit)
    await store.appEdits.put({ ...edit, html: '<p>2</p>', createdAtMs: 1_700_000_000_456 })
    expect(await store.appEdits.list(A, 'sess_e')).toEqual([{ ...edit, html: '<p>2</p>', createdAtMs: 1_700_000_000_456 }])
    expect(await store.appEdits.get(A, 'sess_e', 'app_1')).toMatchObject({ html: '<p>2</p>' })
    expect(await store.appEdits.get(B, 'sess_e', 'app_1')).toBeUndefined()
    expect(await store.appEdits.list(B, 'sess_e')).toEqual([])
  })

  it('lists only ready replays of the bot, newest first, and deletes by owner', async () => {
    const store = await harness.fresh()
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    const replay = (id: string, over: Record<string, unknown> = {}) => ({ id, owner: A, botId: 'bot_1', sessionId: 's1', turnId: 't1', environmentId: 'env_1', startedAt: 100, durationSeconds: 5.5, sizeBytes: 1000, title: 'Check', stepsCount: 2, state: 'ready' as const, ...over })
    await store.replays.put(replay('rpl_1'))
    await store.replays.put(replay('rpl_2', { startedAt: 200 }))
    await store.replays.put(replay('rpl_3', { state: 'recording' }))
    expect((await store.replays.list(A, 'bot_1')).map(row => row.id)).toEqual(['rpl_2', 'rpl_1'])
    await store.replays.put(replay('rpl_3', { state: 'ready', startedAt: 300 }))
    expect((await store.replays.list(A, 'bot_1')).map(row => row.id)).toEqual(['rpl_3', 'rpl_2', 'rpl_1'])
    expect(await store.replays.get(B, 'bot_1', 'rpl_1')).toBeUndefined()
    expect((await store.replays.olderThan(150)).map(row => row.id)).toEqual(['rpl_1'])
    expect(await store.replays.bots()).toEqual([{ owner: A, botId: 'bot_1' }])
    expect(await store.replays.delete(A, 'bot_1', 'rpl_1')).toBe(true)
    expect(await store.replays.delete(A, 'bot_1', 'rpl_1')).toBe(false)
  })
})
