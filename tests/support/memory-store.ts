/**
 * In-memory `Store` with the Postgres store's owner scoping, ordering, and
 * pagination. `tests/store.spec.ts` runs the same cases against both.
 */

import type { KanbanCard } from '../../src/kanban/card.ts'
import type { AddonRecord } from '../../src/addons/types.ts'
import type { SandboxServiceRow, SandboxServiceStore } from '../../src/sandbox/services.ts'
import type { OpsSetting, OpsSettingsStore } from '../../src/ops/store.ts'
import { ACTIVE_RUN_STATUSES, type Workflow, type WorkflowRunRecord, type WorkflowStepRecord, type WorkflowVersionRecord } from '../../src/workflows/types.ts'
import type { AppToolRecord } from '../../src/app-tools.ts'
import type { ExternalRun } from '../../src/coding/runs.ts'
import type { OwnerId } from '../../src/auth/authenticator.ts'
import type { EnvironmentRecord, EnvironmentTemplate } from '../../src/environment-types.ts'
import type { ListQuery } from '../../src/http.ts'
import type { ChannelConfigRecord } from '../../src/channels/types.ts'
import {
  RESUMABLE_STATUSES,
  SkillNameTakenError,
  type AgentNoteCollection,
  type AppEditCollection,
  type AppEditRow,
  type AgentNoteRow,
  type LearningDataCollection,
  type LearningLedgerCollection,
  type RecallRow,
  type SkillCollection,
  type SkillVersionCollection,
  type SkillVersionRow,
  type SecretCollection,
  type ExternalRunCollection,
  type SecretRow,
  type UsageCollection,
  type ProblemCollection,
  type SkillRow,
  type FileCollection,
  type FileRow,
  decodeSessionCursor,
  encodeSessionCursor,
  type LibrarySource,
  type OwnedCollection,
  type WorkflowRunCollection,
  type WorkflowStepCollection,
  type WorkflowVersionCollection,
  type RoomMessageCollection,
  type ProjectCollection,
  type SessionIndexPatch,
  type SessionIndexRow,
  type SessionListQuery,
  type Store,
} from '../../src/store/store.ts'
import type { AgentryPreset, McpServerRecord, BotDepartment, BotProfile, OAIAgent, OAIListResponse, OAIProject, ProjectListQuery, Room, RoomMessage, RoomQueueEntry } from '../../src/types.ts'
import type { ChannelBinding, ChannelPairCode } from '../../src/channels/types.ts'
import type { NotificationCollection, NotificationData } from '../../src/notify/types.ts'
import type { ModelKindCollection } from '../../src/store/store.ts'
import type { PublishedCollection, PublishedSiteRow } from '../../src/publish/types.ts'
import type { ReplayCollection, ReplayRow } from '../../src/replay/types.ts'
import type { PriceOverride, ProblemRow, UsageEventRow, UsageSettings } from '../../src/usage/types.ts'

interface Entry<T> {
  owner: OwnerId
  value: T
  /** Insertion order; stands in for the Postgres insertion timestamp. */
  seq: number
}

/** Compare by insertion order, then id. */
function byInsertion<T extends { id: string }>(a: Entry<T>, b: Entry<T>): number {
  return a.seq - b.seq || (a.value.id < b.value.id ? -1 : a.value.id > b.value.id ? 1 : 0)
}

/** Compare session rows newest first: `createdAt` desc, then `id` desc. */
function newestFirst(a: SessionIndexRow, b: SessionIndexRow): number {
  return b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
}

/** Copy a session row, including its stored setup. */
function cloneRow(row: SessionIndexRow): SessionIndexRow {
  return structuredClone(row)
}

/** Fake `Store`. Set `failure` to make every call reject with it. */
export class MemoryStore implements Store {
  /** When set, every method rejects with this error. */
  failure: Error | undefined
  readonly #owners = new Set<OwnerId>()
  readonly #sessions = new Map<string, SessionIndexRow>()
  readonly #audit: Array<{ actor: OwnerId; action: string; target: string; at: Date }> = []
  #seq = 0
  #closed = false

  readonly #agentRecords: OwnedCollection<OAIAgent> = this.#collection<OAIAgent>()
  /** Like Postgres, deleting an agent deletes its notes. */
  readonly agents: OwnedCollection<OAIAgent> = {
    ...this.#agentRecords,
    delete: async (owner, id) => {
      const removed = await this.#agentRecords.delete(owner, id)
      if (removed) for (const [noteId, note] of this.#notes) if (note.owner === owner && note.agent_id === id) this.#notes.delete(noteId)
      return removed
    },
  }
  readonly #botRecords: OwnedCollection<BotProfile> = this.#collection<BotProfile>()
  /** Owner of each bot, for `workingBots`. */
  readonly #botOwners = new Map<string, OwnerId>()
  readonly bots: OwnedCollection<BotProfile> = {
    ...this.#botRecords,
    create: async (owner, value) => {
      const made = await this.#botRecords.create(owner, value)
      this.#botOwners.set(value.id, owner)
      return made
    },
    delete: async (owner, id) => {
      this.#botOwners.delete(id)
      return this.#botRecords.delete(owner, id)
    },
  }
  async workingBots(): Promise<Array<{ owner: OwnerId; id: string }>> {
    this.#check()
    const found: Array<{ owner: OwnerId; id: string }> = []
    for (const [id, owner] of this.#botOwners) if ((await this.#botRecords.get(owner, id))?.presence === 'working') found.push({ owner, id })
    return found
  }
  readonly botDepartments: OwnedCollection<BotDepartment> = this.#collection<BotDepartment>()
  readonly agentryPresets: OwnedCollection<AgentryPreset> = this.#collection<AgentryPreset>()
  readonly mcpServers: OwnedCollection<McpServerRecord> = this.#collection<McpServerRecord>()
  readonly addons: OwnedCollection<AddonRecord> = this.#collection<AddonRecord>()
  readonly #kanbanRecords: OwnedCollection<KanbanCard> = this.#collection<KanbanCard>()
  /** Owner and latest status per card, for `kanbanOwners`. */
  readonly #kanbanSeen = new Map<string, { owner: OwnerId; status: string }>()
  readonly kanbanCards: OwnedCollection<KanbanCard> = {
    ...this.#kanbanRecords,
    create: async (owner, value) => {
      const made = await this.#kanbanRecords.create(owner, value)
      this.#kanbanSeen.set(value.id, { owner, status: value.status })
      return made
    },
    update: async (owner, id, value) => {
      const saved = await this.#kanbanRecords.update(owner, id, value)
      if (saved !== undefined) this.#kanbanSeen.set(id, { owner, status: value.status })
      return saved
    },
    delete: async (owner, id) => {
      this.#kanbanSeen.delete(id)
      return this.#kanbanRecords.delete(owner, id)
    },
  }
  readonly #workflowRecords: OwnedCollection<Workflow> = this.#collection<Workflow>()
  /** Owner per workflow, for `allWorkflows`. */
  readonly #workflowOwners = new Map<string, OwnerId>()
  readonly workflows: OwnedCollection<Workflow> = {
    ...this.#workflowRecords,
    create: async (owner, value) => {
      const made = await this.#workflowRecords.create(owner, value)
      this.#workflowOwners.set(value.id, owner)
      return made
    },
    delete: async (owner, id) => {
      const deleted = await this.#workflowRecords.delete(owner, id)
      if (deleted) this.#workflowOwners.delete(id)
      return deleted
    },
  }
  #workflowVersionRows: Array<{ owner: OwnerId; row: WorkflowVersionRecord }> = []
  #workflowRunRows: Array<{ owner: OwnerId; row: WorkflowRunRecord }> = []
  #workflowStepRows: Array<{ owner: OwnerId; row: WorkflowStepRecord }> = []

  readonly workflowVersions: WorkflowVersionCollection = {
    insert: async (owner, version) => {
      this.#check(); this.#requireOwner(owner)
      this.#workflowVersionRows.push({ owner, row: structuredClone(version) })
    },
    get: async (owner, workflowId, id) => (await this.workflowVersions.list(owner, workflowId)).find(version => version.id === id),
    list: async (owner, workflowId) => {
      this.#check()
      return this.#workflowVersionRows.filter(entry => entry.owner === owner && entry.row.workflow_id === workflowId).map(entry => structuredClone(entry.row)).reverse()
    },
    prune: async (owner, workflowId, keep) => {
      const newest = await this.workflowVersions.list(owner, workflowId)
      const ranked = [...newest.filter(version => version.kind !== 'auto'), ...newest.filter(version => version.kind === 'auto')]
      const dropped = new Set(ranked.slice(keep).map(version => version.id))
      this.#workflowVersionRows = this.#workflowVersionRows.filter(entry => !dropped.has(entry.row.id))
    },
  }

  readonly workflowRuns: WorkflowRunCollection = {
    insert: async (owner, run) => {
      this.#check(); this.#requireOwner(owner)
      const existing = run.idempotency_key === null ? undefined : this.#workflowRunRows.find(entry => entry.owner === owner && entry.row.workflow_id === run.workflow_id && entry.row.idempotency_key === run.idempotency_key)
      if (existing !== undefined) return { run: structuredClone(existing.row), created: false }
      this.#workflowRunRows.push({ owner, row: structuredClone(run) })
      return { run: structuredClone(run), created: true }
    },
    get: async (owner, id) => {
      this.#check()
      const entry = this.#workflowRunRows.find(item => item.owner === owner && item.row.id === id)
      return entry === undefined ? undefined : structuredClone(entry.row)
    },
    update: async (owner, run) => {
      this.#check()
      const entry = this.#workflowRunRows.find(item => item.owner === owner && item.row.id === run.id)
      if (entry === undefined) return undefined
      entry.row = structuredClone(run)
      return structuredClone(run)
    },
    list: async (owner, workflowId, query) => {
      this.#check()
      let rows = this.#workflowRunRows.filter(entry => entry.owner === owner && entry.row.workflow_id === workflowId).map(entry => structuredClone(entry.row)).reverse()
      const cursor = rows.findIndex(run => run.id === query.before)
      if (cursor !== -1) rows = rows.slice(cursor + 1)
      return rows.slice(0, query.limit)
    },
    active: async () => {
      this.#check()
      return this.#workflowRunRows.filter(entry => ACTIVE_RUN_STATUSES.includes(entry.row.status)).map(entry => ({ owner: entry.owner, run: structuredClone(entry.row) }))
    },
    lastScheduled: async (owner, workflowId, triggerNodeId) =>
      (await this.workflowRuns.list(owner, workflowId, { limit: Number.MAX_SAFE_INTEGER })).find(run => run.source === 'schedule' && run.trigger_node_id === triggerNodeId),
    countFinished: async (owner, before) => this.#finishedRuns(owner, before).length,
    deleteFinished: async (owner, before) => {
      const gone = this.#finishedRuns(owner, before)
      for (const id of gone) {
        this.#workflowRunRows.splice(this.#workflowRunRows.findIndex(entry => entry.row.id === id), 1)
        for (let at = this.#workflowStepRows.length - 1; at >= 0; at -= 1) if (this.#workflowStepRows[at]!.row.run_id === id) this.#workflowStepRows.splice(at, 1)
      }
      return gone.length
    },
  }

  /** Rows have no time here: every finished run is old, except the last scheduled one of a trigger. */
  #finishedRuns(owner: OwnerId, before: Date): string[] {
    const mine = this.#workflowRunRows.filter(entry => entry.owner === owner).map(entry => entry.row)
    if (before.getTime() < Date.now()) return []
    return mine.filter((run, at) => !ACTIVE_RUN_STATUSES.includes(run.status)
      && !(run.source === 'schedule' && !mine.slice(at + 1).some(later => later.source === 'schedule' && later.workflow_id === run.workflow_id && later.trigger_node_id === run.trigger_node_id))).map(run => run.id)
  }

  readonly workflowSteps: WorkflowStepCollection = {
    insert: async (owner, step) => {
      this.#check(); this.#requireOwner(owner)
      this.#workflowStepRows.push({ owner, row: structuredClone(step) })
    },
    running: async () => {
      this.#check()
      return this.#workflowStepRows.filter(entry => entry.row.status === 'running').map(entry => ({ owner: entry.owner, step: structuredClone(entry.row) }))
    },
    get: async (owner, id) => {
      this.#check()
      const entry = this.#workflowStepRows.find(item => item.owner === owner && item.row.id === id)
      return entry === undefined ? undefined : structuredClone(entry.row)
    },
    forRun: async (owner, runId) => {
      this.#check()
      return this.#workflowStepRows.filter(entry => entry.owner === owner && entry.row.run_id === runId).map(entry => structuredClone(entry.row))
    },
    transition: async (owner, id, from, patch) => {
      this.#check()
      const entry = this.#workflowStepRows.find(item => item.owner === owner && item.row.id === id)
      if (entry === undefined || !from.includes(entry.row.status)) return undefined
      entry.row = { ...entry.row, ...structuredClone(patch) }
      return structuredClone(entry.row)
    },
  }

  async allWorkflows(): Promise<Array<{ owner: OwnerId; workflow: Workflow }>> {
    const found = await Promise.all([...this.#workflowOwners].map(async ([id, owner]) => ({ owner, workflow: (await this.#workflowRecords.get(owner, id))! })))
    return found
  }

  async deleteWorkflowData(owner: OwnerId, workflowId: string): Promise<void> {
    this.#check()
    const keep = (entry: { owner: OwnerId; row: { workflow_id: string } }) => entry.owner !== owner || entry.row.workflow_id !== workflowId
    this.#workflowStepRows = this.#workflowStepRows.filter(keep)
    this.#workflowRunRows = this.#workflowRunRows.filter(keep)
    this.#workflowVersionRows = this.#workflowVersionRows.filter(keep)
    await this.workflows.delete(owner, workflowId)
  }

  async kanbanOwners(): Promise<OwnerId[]> {
    this.#check()
    return [...new Set([...this.#kanbanSeen.values()].filter(c => c.status === 'scheduled' || c.status === 'ready' || c.status === 'running').map(c => c.owner))]
  }
  readonly rooms: OwnedCollection<Room> = this.#collection<Room>()
  readonly #roomMessageRecords: OwnedCollection<RoomMessage> = this.#collection<RoomMessage>()
  readonly roomMessages: RoomMessageCollection = {
    ...this.#roomMessageRecords,
    forRoom: async (owner, roomId, limit) => {
      const page = await this.#roomMessageRecords.list(owner, { limit: Number.MAX_SAFE_INTEGER, order: 'asc' })
      return page.data.filter(message => message.room_id === roomId).slice(-limit)
    },
  }
  readonly roomQueue: OwnedCollection<RoomQueueEntry> = this.#collection<RoomQueueEntry>()
  readonly templates: OwnedCollection<EnvironmentTemplate> = this.#collection<EnvironmentTemplate>()
  readonly environments: OwnedCollection<EnvironmentRecord> = this.#collection<EnvironmentRecord>()
  readonly librarySources: OwnedCollection<LibrarySource> = this.#collection<LibrarySource>()
  readonly appTools: OwnedCollection<AppToolRecord> = this.#collection<AppToolRecord>()
  readonly #channelBindings = new Map<string, ChannelBinding>()
  readonly #channelCodes = new Map<string, ChannelPairCode>()
  readonly #channelConfigs = new Map<string, ChannelConfigRecord>()
  readonly channelBindings = {
    list: async (owner: OwnerId) => { this.#check(); return [...this.#channelBindings.values()].filter(row => row.ownerId === owner).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).map(row => structuredClone(row)) },
    find: async (provider: string, platformUserId: string) => { this.#check(); const row = [...this.#channelBindings.values()].find(item => item.provider === provider && item.platformUserId === platformUserId); return row ? structuredClone(row) : undefined },
    bind: async (owner: OwnerId, provider: string, platformUserId: string, agentId: string | null) => {
      this.#check(); this.#requireOwner(owner)
      const old = [...this.#channelBindings.values()].find(item => item.provider === provider && item.platformUserId === platformUserId)
      const row: ChannelBinding = { id: old?.id ?? `chb_${this.#seq++}`, ownerId: owner, provider, platformUserId, agentId, sessionId: old?.ownerId === owner ? old.sessionId : null, createdAt: old?.createdAt ?? new Date(), updatedAt: new Date() }
      this.#channelBindings.set(row.id, row); return structuredClone(row)
    },
    setSession: async (owner: OwnerId, id: string, sessionId: string) => { this.#check(); const row = this.#channelBindings.get(id); if (row?.ownerId === owner) { row.sessionId = sessionId; row.updatedAt = new Date() } },
    setAgent: async (owner: OwnerId, id: string, agentId: string) => { this.#check(); const row = this.#channelBindings.get(id); if (row?.ownerId === owner) { row.agentId = agentId; row.sessionId = null; row.updatedAt = new Date() } },
    delete: async (owner: OwnerId, id: string) => { this.#check(); const row = this.#channelBindings.get(id); return row?.ownerId === owner ? this.#channelBindings.delete(id) : false },
  }
  readonly channelCodes = {
    create: async (code: ChannelPairCode) => { this.#check(); this.#requireOwner(code.ownerId); this.#channelCodes.set(code.id, structuredClone(code)) },
    consume: async (codeHash: string, provider: string, platformUserId: string) => {
      this.#check()
      const code = [...this.#channelCodes.values()].find(row => row.codeHash === codeHash && row.provider === provider && row.consumedAt === null && row.expiresAt > new Date())
      if (!code) return undefined
      code.consumedAt = new Date()
      const old = [...this.#channelBindings.values()].find(item => item.provider === provider && item.platformUserId === platformUserId)
      const row: ChannelBinding = { id: old?.id ?? `chb_${this.#seq++}`, ownerId: code.ownerId, provider, platformUserId, agentId: code.agentId, sessionId: old?.ownerId === code.ownerId ? old.sessionId : null, createdAt: old?.createdAt ?? new Date(), updatedAt: new Date() }
      this.#channelBindings.set(row.id, row); return structuredClone(row)
    },
    deleteForOwner: async (owner: OwnerId, id: string) => { this.#check(); const row = this.#channelCodes.get(id); return row?.ownerId === owner && row.consumedAt === null ? this.#channelCodes.delete(id) : false },
  }
  readonly #ops = new Map<string, OpsSetting>()
  readonly opsSettings: OpsSettingsStore = {
    get: async (key) => { this.#check(); return structuredClone(this.#ops.get(key)) },
    put: async (key, setting) => { this.#check(); this.#ops.set(key, structuredClone(setting)) },
    list: async (prefix) => { this.#check(); return [...this.#ops].filter(([key]) => key.startsWith(prefix)).map(([key, setting]) => ({ key, ...structuredClone(setting) })) },
  }

  async databaseInfo(): Promise<{ name: string; bytes: number }> { this.#check(); return { name: 'Memory', bytes: 0 } }

  readonly #sandboxServices = new Map<string, SandboxServiceRow>()
  readonly sandboxServices: SandboxServiceStore = {
    list: async () => { this.#check(); return [...this.#sandboxServices.values()].map(row => structuredClone(row)) },
    put: async (row) => { this.#check(); this.#sandboxServices.set(row.id, structuredClone(row)) },
    delete: async (id) => { this.#check(); this.#sandboxServices.delete(id) },
    sandboxes: async () => {
      this.#check()
      const rows = [] as Array<{ sandbox_id: string; service_id: string | null }>
      for (const owner of this.#owners) {
        for (const env of (await this.environments.list(owner as OwnerId, { limit: 100 })).data) {
          const { sandbox_id, service_id } = env.provider_metadata
          if (sandbox_id !== undefined) rows.push({ sandbox_id, service_id: service_id ?? null })
        }
      }
      return rows
    },
  }
  readonly channelConfigs = {
    list: async () => { this.#check(); return [...this.#channelConfigs.values()].map(row => structuredClone(row)) },
    get: async (provider: string) => { this.#check(); const row = this.#channelConfigs.get(provider); return row ? structuredClone(row) : undefined },
    put: async (value: ChannelConfigRecord) => { this.#check(); this.#channelConfigs.set(value.provider, structuredClone(value)); return structuredClone(value) },
    delete: async (provider: string) => { this.#check(); return this.#channelConfigs.delete(provider) },
  }

  readonly #projects = new Map<string, Entry<OAIProject>>()

  readonly projects: ProjectCollection = {
    create: async (owner, value) => {
      this.#check()
      this.#requireOwner(owner)
      if (this.#projects.has(value.id)) throw new Error(`duplicate project ${value.id}`)
      this.#projects.set(value.id, { owner, value: structuredClone(value), seq: this.#seq++ })
      return structuredClone(value)
    },
    get: async (owner, id) => {
      this.#check()
      const entry = this.#projects.get(id)
      return entry !== undefined && entry.owner === owner ? structuredClone(entry.value) : undefined
    },
    update: async (owner, id, value) => {
      this.#check()
      const entry = this.#projects.get(id)
      if (entry === undefined || entry.owner !== owner) return undefined
      entry.value = structuredClone(value)
      return structuredClone(value)
    },
    delete: async (owner, id) => {
      this.#check()
      const entry = this.#projects.get(id)
      if (entry === undefined || entry.owner !== owner) return false
      return this.#projects.delete(id)
    },
    list: async (q: ProjectListQuery) => {
      this.#check()
      const limit = q.limit ?? 20
      const status = q.status ?? 'active'
      let rows = [...this.#projects.values()]
        .filter(entry => entry.owner === q.owner && (status === 'all' || entry.value.status === status))
        .sort(byInsertion)
      if (q.order !== 'asc') rows.reverse()
      if (q.after !== undefined) {
        const cursor = rows.findIndex(entry => entry.value.id === q.after)
        if (cursor !== -1) rows = rows.slice(cursor + 1)
      }
      const data = rows.slice(0, limit).map(entry => structuredClone(entry.value))
      return {
        object: 'list' as const,
        data,
        first_id: data[0]?.id ?? null,
        last_id: data.at(-1)?.id ?? null,
        has_more: rows.length > limit,
      }
    },
    countSessions: async (owner, id) => {
      this.#check()
      const entry = this.#projects.get(id)
      if (entry === undefined || entry.owner !== owner) return 0
      return [...this.#sessions.values()].filter(row => row.ownerId === owner && row.projectId === id).length
    },
  }

  readonly #runs = new Map<string, { owner: OwnerId; run: ExternalRun; seq: number }>()
  readonly externalRuns: ExternalRunCollection = {
    put: (owner, run) => this.#async(() => { this.#runs.set(run.id, { owner, run: structuredClone(run), seq: this.#runs.get(run.id)?.seq ?? this.#seq++ }) }),
    list: (owner, sessionId) => this.#async(() => [...this.#runs.values()].filter(e => e.owner === owner && e.run.session_id === sessionId).sort((a, b) => a.seq - b.seq).map(e => structuredClone(e.run))),
    interruptRunning: () => this.#async(() => {
      let count = 0
      for (const entry of this.#runs.values()) {
        if (entry.run.status !== 'running') continue
        entry.run = { ...entry.run, status: 'interrupted', closed_at: Math.floor(Date.now() / 1000) }
        count += 1
      }
      return count
    }),
  }

  readonly #usageEvents = new Map<string, UsageEventRow>()
  readonly #usageSettings = new Map<string, UsageSettings>()
  readonly #usagePrices = new Map<string, PriceOverride>()
  readonly usage: UsageCollection = {
    record: row => this.#async(() => {
      const key = `${row.owner}\0${row.sessionId}\0${row.turnId}`
      if (this.#usageEvents.has(key)) return false
      this.#usageEvents.set(key, { ...row })
      return true
    }),
    list: (owner, from, to) => this.#async(() => [...this.#usageEvents.values()].filter(row => row.owner === owner && row.at >= from && row.at < to).sort((a, b) => a.at - b.at).map(row => ({ ...row }))),
    spend: (owner, from, scope) => this.#async(() => [...this.#usageEvents.values()]
      .filter(row => row.owner === owner && row.at >= from && (scope?.botId === undefined || row.botId === scope.botId) && (scope?.agentId === undefined || row.agentId === scope.agentId))
      .reduce((sum, row) => sum + (row.costUsd ?? 0), 0)),
    models: owner => this.#async(() => {
      const found = new Map<string, string>()
      for (const row of [...this.#usageEvents.values()].filter(r => r.owner === owner).sort((a, b) => a.at - b.at)) found.set(row.model, row.provider)
      return [...found].map(([model, provider]) => ({ model, provider }))
    }),
    prune: before => this.#async(() => {
      let removed = 0
      for (const [key, row] of this.#usageEvents) if (row.at < before) { this.#usageEvents.delete(key); removed += 1 }
      return removed
    }),
    getSettings: owner => this.#async(() => structuredClone(this.#usageSettings.get(owner) ?? { limits: { daily_usd: null, monthly_usd: null, per_bot: {}, per_agent: {}, warn_at: 0.8 }, warned: {} })),
    putSettings: (owner, settings) => this.#async(() => { this.#usageSettings.set(owner, structuredClone(settings)) }),
    listPrices: owner => this.#async(() => [...this.#usagePrices].filter(([key]) => key.startsWith(`${owner}\0`)).map(([, price]) => ({ ...price })).sort((a, b) => a.model.localeCompare(b.model))),
    putPrice: (owner, price) => this.#async(() => { this.#usagePrices.set(`${owner}\0${price.model}`, { ...price }) }),
    deletePrice: (owner, model) => this.#async(() => { this.#usagePrices.delete(`${owner}\0${model}`) }),
  }

  readonly #problems: ProblemRow[] = []
  #problemSeq = 0
  readonly problems: ProblemCollection = {
    upsertOpen: (owner, input, at) => this.#async(() => {
      const open = this.#problems.find(row => row.owner === owner && row.kind === input.kind && row.key === input.key && row.dismissedAt === null && row.resolvedAt === null)
      if (open !== undefined) {
        open.title = input.title
        open.detail = input.detail
        if (input.data !== undefined && input.data !== null) open.data = structuredClone(input.data)
        open.sessionId = input.sessionId ?? open.sessionId
        open.agentId = input.agentId ?? open.agentId
        open.botId = input.botId ?? open.botId
        open.taskId = input.taskId ?? open.taskId
        return structuredClone(open)
      }
      this.#problemSeq += 1
      const row: ProblemRow = {
        id: `prb_${String(this.#problemSeq)}`, owner, kind: input.kind, key: input.key, createdAt: at, sessionId: input.sessionId ?? null, agentId: input.agentId ?? null,
        botId: input.botId ?? null, taskId: input.taskId ?? null, title: input.title, detail: input.detail, data: input.data === undefined || input.data === null ? null : structuredClone(input.data),
        dismissedAt: null, resolvedAt: null,
      }
      this.#problems.push(row)
      return structuredClone(row)
    }),
    list: (owner, state) => this.#async(() => this.#problems
      .filter(row => row.owner === owner && (state === 'all' || (row.dismissedAt === null && row.resolvedAt === null)))
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1)).map(row => structuredClone(row))),
    get: (owner, id) => this.#async(() => {
      const row = this.#problems.find(r => r.owner === owner && r.id === id)
      return row === undefined ? undefined : structuredClone(row)
    }),
    dismiss: (owner, id, at) => this.#async(() => {
      const row = this.#problems.find(r => r.owner === owner && r.id === id)
      if (row === undefined) return undefined
      if (row.dismissedAt === null && row.resolvedAt === null) row.dismissedAt = at
      return structuredClone(row)
    }),
    resolve: (owner, match, at) => this.#async(() => {
      let closed = 0
      for (const row of this.#problems) {
        if (row.owner !== owner || row.dismissedAt !== null || row.resolvedAt !== null) continue
        if (match.kinds !== undefined && !match.kinds.includes(row.kind)) continue
        if (match.key !== undefined && row.key !== match.key) continue
        if (match.sessionId !== undefined && row.sessionId !== match.sessionId) continue
        if (match.taskId !== undefined && row.taskId !== match.taskId) continue
        row.resolvedAt = at
        closed += 1
      }
      return closed
    }),
    openOfKind: kinds => this.#async(() => this.#problems.filter(row => kinds.includes(row.kind) && row.dismissedAt === null && row.resolvedAt === null).map(row => structuredClone(row))),
    prune: before => this.#async(() => {
      const keep = this.#problems.filter(row => (row.dismissedAt ?? row.resolvedAt ?? Infinity) >= before)
      const removed = this.#problems.length - keep.length
      this.#problems.splice(0, this.#problems.length, ...keep)
      return removed
    }),
  }
  readonly #modelKinds = new Map<string, 'decision' | 'embedding'>()
  readonly modelKinds: ModelKindCollection = {
    all: () => this.#async(() => Object.fromEntries(this.#modelKinds)),
    set: kinds => this.#async(() => { for (const [model, kind] of Object.entries(kinds)) { if (kind === 'chat') this.#modelKinds.delete(model); else this.#modelKinds.set(model, kind) } }),
    forget: models => this.#async(() => { for (const model of models) this.#modelKinds.delete(model) }),
  }

  readonly #notifications = new Map<string, NotificationData>()
  readonly notifications: NotificationCollection = {
    get: owner => this.#async(() => { const data = this.#notifications.get(owner); return data === undefined ? undefined : structuredClone(data) }),
    put: (owner, data) => this.#async(() => { this.#notifications.set(owner, structuredClone(data)) }),
  }

  readonly #published = new Map<string, PublishedSiteRow>()
  readonly published: PublishedCollection = {
    list: owner => this.#async(() => [...this.#published.values()].filter(row => row.owner === owner).sort((a, b) => b.updatedAt - a.updatedAt).map(row => ({ ...row }))),
    get: (owner, id) => this.#async(() => { const row = this.#published.get(id); return row?.owner === owner ? { ...row } : undefined }),
    findByName: (owner, name, destination) => this.#async(() => { const row = [...this.#published.values()].find(r => r.owner === owner && r.name === name && r.destination === destination); return row === undefined ? undefined : { ...row } }),
    findBySlug: slug => this.#async(() => { const row = [...this.#published.values()].find(r => r.destination === 'agentry' && r.siteRef === slug); return row === undefined ? undefined : { ...row } }),
    put: row => this.#async(() => { this.#requireOwner(row.owner); this.#published.set(row.id, { ...row }) }),
    delete: (owner, id) => this.#async(() => this.#published.get(id)?.owner === owner && this.#published.delete(id)),
  }

  readonly #appEdits = new Map<string, AppEditRow>()
  readonly appEdits: AppEditCollection = {
    put: row => this.#async(() => { this.#appEdits.set(`${row.sessionId}\0${row.appId}`, { ...row }) }),
    get: (owner, sessionId, appId) => this.#async(() => { const row = this.#appEdits.get(`${sessionId}\0${appId}`); return row?.owner === owner ? { ...row } : undefined }),
    list: (owner, sessionId) => this.#async(() => [...this.#appEdits.values()].filter(r => r.owner === owner && r.sessionId === sessionId).map(r => ({ ...r }))),
  }

  readonly #replays = new Map<string, ReplayRow>()
  readonly replays: ReplayCollection = {
    put: row => this.#async(() => { this.#requireOwner(row.owner); this.#replays.set(row.id, { ...row }) }),
    list: (owner, botId) => this.#async(() => [...this.#replays.values()].filter(r => r.owner === owner && r.botId === botId && r.state === 'ready').sort((a, b) => b.startedAt - a.startedAt).map(r => ({ ...r }))),
    get: (owner, botId, id) => this.#async(() => { const row = this.#replays.get(id); return row?.owner === owner && row.botId === botId ? { ...row } : undefined }),
    delete: (owner, botId, id) => this.#async(() => { const row = this.#replays.get(id); return row?.owner === owner && row.botId === botId && this.#replays.delete(id) }),
    olderThan: before => this.#async(() => [...this.#replays.values()].filter(r => r.startedAt < before).map(r => ({ ...r }))),
    bots: () => this.#async(() => { const seen = new Map<string, { owner: OwnerId; botId: string }>(); for (const r of this.#replays.values()) seen.set(`${r.owner}\0${r.botId}`, { owner: r.owner, botId: r.botId }); return [...seen.values()] }),
  }

  readonly #secrets = new Map<string, SecretRow>()
  readonly secrets: SecretCollection = {
    get: (owner, name) => this.#async(() => {
      const row = this.#secrets.get(`${owner}\0${name}`)
      return row === undefined ? undefined : { ...row }
    }),
    put: (owner, name, value) => this.#async(() => {
      this.#requireOwner(owner)
      const id = `${owner}\0${name}`
      const now = Math.floor(Date.now() / 1000)
      const before = this.#secrets.get(id)
      const row: SecretRow = { sealed: value.sealed, last4: value.last4, meta: value.meta ?? before?.meta ?? {}, created_at: before?.created_at ?? now, updated_at: now }
      this.#secrets.set(id, row)
      return { ...row }
    }),
    list: (owner, prefix) => this.#async(() => [...this.#secrets.entries()]
      .filter(([id]) => id.startsWith(`${owner}\0${prefix}`))
      .map(([id, row]) => ({ ...row, name: id.slice(owner.length + 1) }))
      .sort((a, b) => b.updated_at - a.updated_at || a.name.localeCompare(b.name))),
    setMeta: (owner, name, meta) => this.#async(() => {
      const row = this.#secrets.get(`${owner}\0${name}`)
      if (row === undefined) return false
      this.#secrets.set(`${owner}\0${name}`, { ...row, meta, updated_at: Math.floor(Date.now() / 1000) })
      return true
    }),
    delete: (owner, name) => this.#async(() => this.#secrets.delete(`${owner}\0${name}`)),
  }

  readonly #skillVersions = new Map<string, SkillVersionRow>()

  readonly skillVersions: SkillVersionCollection = {
    insert: row => this.#async(() => {
      const key = `${row.owner}\0${row.skill_id}\0${String(row.version).padStart(10, '0')}`
      if (this.#skillVersions.has(key)) throw new Error(`duplicate skill version ${row.skill_id}#${String(row.version)}`)
      this.#skillVersions.set(key, structuredClone(row))
    }),
    get: (owner, skillId, version) => this.#async(() => {
      const row = this.#skillVersions.get(`${owner}\0${skillId}\0${String(version).padStart(10, '0')}`)
      return row === undefined || row.owner !== owner || row.skill_id !== skillId ? undefined : structuredClone(row)
    }),
    list: (owner, skillId) => this.#async(() => [...this.#skillVersions.values()]
      .filter(row => row.owner === owner && row.skill_id === skillId)
      .sort((a, b) => a.version - b.version)
      .map(row => structuredClone(row))),
    deleteForSkill: (owner, skillId) => this.#async(() => {
      const keys = [...this.#skillVersions.keys()].filter(key => key.startsWith(`${owner}\0${skillId}\0`))
      for (const key of keys) this.#skillVersions.delete(key)
      return keys.length
    }),
  }

  readonly #skills = new Map<string, SkillRow>()

  readonly skills: SkillCollection = {
    insert: (row) => {
      if (this.#skills.has(row.id)) return Promise.reject(new Error(`duplicate skill ${row.id}`))
      for (const other of this.#skills.values()) if (other.owner === row.owner && other.name === row.name) return Promise.reject(new SkillNameTakenError(row.name))
      this.#skills.set(row.id, structuredClone(row))
      return Promise.resolve()
    },
    get: (id, owner) => {
      const row = this.#skills.get(id)
      return Promise.resolve(row !== undefined && row.owner === owner ? structuredClone(row) : undefined)
    },
    list: (owner, filter = {}) => Promise.resolve([...this.#skills.values()]
      .filter(r => r.owner === owner && (filter.scope === undefined || r.scope === filter.scope) && (filter.agentId === undefined || r.agent_id === filter.agentId) && (filter.projectId === undefined || r.project_id === filter.projectId) && (filter.status === undefined || r.status === filter.status))
      .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1))
      .map(r => structuredClone(r))),
    update: (id, owner, patch) => {
      const row = this.#skills.get(id)
      if (row === undefined || row.owner !== owner) return Promise.resolve(undefined)
      const { pending_patch, ...rest } = structuredClone(patch)
      const next: SkillRow = { ...row, ...rest }
      if (pending_patch === null) delete next.pending_patch
      else if (pending_patch !== undefined) next.pending_patch = pending_patch
      this.#skills.set(id, next)
      return Promise.resolve(structuredClone(next))
    },
    delete: (id, owner) => {
      const row = this.#skills.get(id)
      if (row === undefined || row.owner !== owner) return Promise.resolve(undefined)
      this.#skills.delete(id)
      for (const [key, version] of this.#skillVersions) if (version.owner === owner && version.skill_id === id) this.#skillVersions.delete(key)
      return Promise.resolve(row)
    },
    countUse: (id, owner, at) => {
      const row = this.#skills.get(id)
      if (row === undefined || row.owner !== owner) return Promise.resolve(false)
      this.#skills.set(id, { ...row, used_count: (row.used_count ?? 0) + 1, last_used_at: at ?? Math.floor(Date.now() / 1000), lifecycle: row.lifecycle === 'archived' ? 'archived' : 'active' })
      return Promise.resolve(true)
    },
    deleteStagedBefore: (cutoff, chatCutoff = cutoff) => {
      const removed = [...this.#skills.values()].filter(r => r.status === 'pending_review' && r.updated_at < (r.source === 'chat' ? chatCutoff : cutoff))
      for (const r of removed) this.#skills.delete(r.id)
      return Promise.resolve(removed)
    },
  }

  #docs: Array<RecallRow & { owner: string; agent: string }> = []
  readonly #curator = new Map<string, { last_run_at: number | null; proposals: number }>()

  readonly #ledgerState = new Map<string, unknown>()
  readonly #ledgerAudit: Array<{ owner: string; agent: string; action: string; at: number; detail?: unknown }> = []
  readonly #ledgerReviews: Array<{ owner: string; agent: string; at: number; input_tokens: number; output_tokens: number }> = []
  /** Test view of the audit lines of one owner and agent. */
  ledgerAuditOf(owner: string, agent?: string): Array<{ action: string; detail?: unknown }> {
    return this.#ledgerAudit.filter(row => row.owner === owner && (agent === undefined || row.agent === agent))
  }

  readonly learningLedger: LearningLedgerCollection = {
    getState: (owner, agentId, kind, key) => this.#async(() => this.#ledgerState.get(`${owner}\0${agentId}\0${kind}\0${key}`)),
    mutateState: (owner, agentId, kind, key, change) => this.#async(() => {
      const id = `${owner}\0${agentId}\0${kind}\0${key}`
      const next = change(this.#ledgerState.get(id))
      this.#ledgerState.set(id, next)
      return next
    }),
    listState: (owner, agentId, kind) => this.#async(() => [...this.#ledgerState].filter(([id]) => id.startsWith(`${owner}\0${agentId}\0${kind}\0`)).map(([, value]) => value)),
    appendAudit: (owner, agentId, entry) => this.#async(() => { this.#ledgerAudit.push({ owner, agent: agentId, action: entry.action, at: entry.at, detail: entry.detail }) }),
    recordReview: (owner, agentId, entry) => this.#async(() => { this.#ledgerReviews.push({ owner, agent: agentId, ...entry }) }),
    reviewTotals: (owner, dayStart, monthStart) => this.#async(() => {
      const rows = this.#ledgerReviews.filter(row => row.owner === owner && row.at >= monthStart)
      return { day_reviews: rows.filter(row => row.at >= dayStart).length, month_reviews: rows.length, month_tokens: rows.reduce((sum, row) => sum + row.input_tokens + row.output_tokens, 0) }
    }),
    reviewsByAgent: (owner, monthStart) => this.#async(() => {
      const by = new Map<string, { agent_id: string; reviews: number; input_tokens: number; output_tokens: number }>()
      for (const row of this.#ledgerReviews.filter(r => r.owner === owner && r.at >= monthStart)) {
        const entry = by.get(row.agent) ?? { agent_id: row.agent, reviews: 0, input_tokens: 0, output_tokens: 0 }
        entry.reviews += 1
        entry.input_tokens += row.input_tokens
        entry.output_tokens += row.output_tokens
        by.set(row.agent, entry)
      }
      return [...by.values()].sort((a, b) => a.agent_id.localeCompare(b.agent_id))
    }),
    listAudit: (owner, agentId, action, limit) => this.#async(() => this.#ledgerAudit
      .filter(row => row.owner === owner && row.agent === agentId && row.action === action)
      .sort((a, b) => b.at - a.at)
      .slice(0, limit)
      .map(row => ({ at: row.at, detail: row.detail }))),
    deleteAgent: (owner, agentId) => this.#async(() => {
      for (const id of [...this.#ledgerState.keys()]) if (id.startsWith(`${owner}\0${agentId}\0`)) this.#ledgerState.delete(id)
      for (const list of [this.#ledgerAudit, this.#ledgerReviews]) {
        for (let i = list.length - 1; i >= 0; i -= 1) if (list[i]?.owner === owner && list[i]?.agent === agentId) list.splice(i, 1)
      }
    }),
  }

  readonly learningData: LearningDataCollection = {
    indexMessages: (owner, agentId, sessionId, messages) => this.#async(() => {
      for (const message of messages) {
        if (message.text.trim() === '') continue
        const seq = this.#docs.filter(d => d.owner === owner && d.agent === agentId && d.session_id === sessionId).length + 1
        this.#docs.push({ owner, agent: agentId, session_id: sessionId, seq, role: message.role, text: message.text, created_at: Math.floor(Date.now() / 1000) })
      }
    }),
    searchSessions: (owner, agentId, query, limit, excludeSessionId) => this.#async(() => {
      const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])]
      const score = (text: string, all: boolean): number => {
        const hit = words.filter(w => text.toLowerCase().includes(w)).length
        return all && hit < words.length ? 0 : hit
      }
      const best = new Map<string, RecallRow & { rank: number }>()
      const scan = (all: boolean): void => {
      for (const d of this.#docs) {
        if (d.owner !== owner || d.agent !== agentId || d.session_id === excludeSessionId) continue
        const rank = score(d.text, all)
        if (rank === 0) continue
        const current = best.get(d.session_id)
        if (current === undefined || rank > current.rank) best.set(d.session_id, { session_id: d.session_id, seq: d.seq, role: d.role, text: d.text, created_at: d.created_at, rank })
      }
      }
      scan(true)
      if (best.size === 0) scan(false)
      return [...best.values()].sort((a, b) => b.rank - a.rank || b.created_at - a.created_at).slice(0, limit).map(({ rank: _rank, ...row }) => row)
    }),
    searchWithin: (owner, agentId, sessionId, query, limit) => this.#async(() => {
      const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])]
      return this.#docs
        .filter(d => d.owner === owner && d.agent === agentId && d.session_id === sessionId && words.some(w => d.text.toLowerCase().includes(w)))
        .slice(0, limit).map(({ owner: _o, agent: _a, ...row }) => row)
    }),
    window: (owner, agentId, sessionId, seq, radius) => this.#async(() => this.#docs
      .filter(d => d.owner === owner && d.agent === agentId && d.session_id === sessionId && d.seq >= seq - radius && d.seq <= seq + radius)
      .map(({ owner: _o, agent: _a, ...row }) => row)),
    edge: (owner, agentId, sessionId, which, count) => this.#async(() => {
      const all = this.#docs.filter(d => d.owner === owner && d.agent === agentId && d.session_id === sessionId).map(({ owner: _o, agent: _a, ...row }) => row)
      return { rows: which === 'head' ? all.slice(0, count) : all.slice(-count), total: all.length }
    }),
    headers: (owner, agentId, sessionIds) => this.#async(() => {
      const found = new Map<string, { title: string; at: number }>()
      for (const d of this.#docs) {
        if (d.owner === owner && d.agent === agentId && sessionIds.includes(d.session_id) && !found.has(d.session_id)) found.set(d.session_id, { title: d.text.replace(/\s+/gu, ' ').trim().slice(0, 80), at: d.created_at })
      }
      return found
    }),
    deleteSession: (owner, sessionId) => this.#async(() => { this.#docs = this.#docs.filter(d => !(d.owner === owner && d.session_id === sessionId)) }),
    deleteAgent: (owner, agentId) => this.#async(() => {
      this.#docs = this.#docs.filter(d => !(d.owner === owner && d.agent === agentId))
      this.#curator.delete(`${owner}\0${agentId}`)
    }),
    getCurator: (owner, agentId) => this.#async(() => this.#curator.get(`${owner}\0${agentId}`) ?? { last_run_at: null, proposals: 0 }),
    putCurator: (owner, agentId, state) => this.#async(() => { this.#curator.set(`${owner}\0${agentId}`, { ...state }) }),
  }

  readonly #notes = new Map<string, AgentNoteRow>()

  readonly agentNotes: AgentNoteCollection = {
    insert: row => this.#async(() => {
      if (this.#notes.has(row.id)) throw new Error(`duplicate note ${row.id}`)
      this.#notes.set(row.id, structuredClone(row))
    }),
    get: (owner, agentId, id) => this.#async(() => {
      const row = this.#notes.get(id)
      return row !== undefined && row.owner === owner && row.agent_id === agentId ? structuredClone(row) : undefined
    }),
    list: (owner, agentId, filter = {}) => this.#async(() => [...this.#notes.values()]
      .filter(r => r.owner === owner && r.agent_id === agentId && (filter.status === undefined || r.status === filter.status))
      .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1))
      .map(r => structuredClone(r))),
    update: (owner, agentId, id, patch) => this.#async(() => {
      const row = this.#notes.get(id)
      if (row === undefined || row.owner !== owner || row.agent_id !== agentId) return undefined
      const next = { ...row, ...structuredClone(patch) }
      this.#notes.set(id, next)
      return structuredClone(next)
    }),
    delete: (owner, agentId, id) => this.#async(() => {
      const row = this.#notes.get(id)
      if (row === undefined || row.owner !== owner || row.agent_id !== agentId) return false
      return this.#notes.delete(id)
    }),
    deleteAll: (owner, agentId) => this.#async(() => {
      let removed = 0
      for (const [id, row] of this.#notes) if (row.owner === owner && row.agent_id === agentId) { this.#notes.delete(id); removed += 1 }
      return removed
    }),
    pendingByAgent: owner => this.#async(() => {
      const counts: Record<string, number> = {}
      for (const row of this.#notes.values()) if (row.owner === owner && row.status === 'pending_review') counts[row.agent_id] = (counts[row.agent_id] ?? 0) + 1
      return counts
    }),
  }

  readonly #files = new Map<string, FileRow>()

  readonly files: FileCollection = {
    insert: async (row) => {
      this.#check()
      this.#requireOwner(row.ownerId)
      if (this.#files.has(row.id)) throw new Error(`duplicate file ${row.id}`)
      this.#files.set(row.id, structuredClone(row))
    },
    get: async (id, owner) => {
      this.#check()
      const row = this.#files.get(id)
      return row !== undefined && row.ownerId === owner ? structuredClone(row) : undefined
    },
    getMany: async (owner, ids) => {
      this.#check()
      return ids.flatMap((id) => {
        const row = this.#files.get(id)
        return row !== undefined && row.ownerId === owner ? [structuredClone(row)] : []
      })
    },
    deleteStaged: async (id, owner) => {
      this.#check()
      const row = this.#files.get(id)
      if (row === undefined || row.ownerId !== owner) return undefined
      if (row.status !== 'staged') return 'attached'
      this.#files.delete(id)
      return structuredClone(row)
    },
    stagedBytes: async (owner) => {
      this.#check()
      return [...this.#files.values()].filter(row => row.ownerId === owner && row.status === 'staged').reduce((sum, row) => sum + row.bytes, 0)
    },
    claim: async (owner, ids, sessionId) => {
      this.#check()
      const rows = ids.map(id => this.#files.get(id))
      if (rows.some(row => row === undefined || row.ownerId !== owner || row.status !== 'staged') || new Set(ids).size !== ids.length) return undefined
      const now = new Date()
      return rows.map((row) => {
        row!.status = 'attached'
        row!.sessionId = sessionId
        row!.attachedAt = now
        return structuredClone(row!)
      })
    },
    markAttached: async (id, owner, patch) => {
      this.#check()
      const row = this.#files.get(id)
      if (row === undefined || row.ownerId !== owner || row.status !== 'attached') return
      row.attachment = structuredClone(patch.attachment)
      row.workspacePath = patch.workspacePath
    },
    release: async (owner, ids) => {
      this.#check()
      for (const id of ids) {
        const row = this.#files.get(id)
        if (row === undefined || row.ownerId !== owner || row.status !== 'attached') continue
        row.status = 'staged'
        row.sessionId = null
        row.attachment = null
        row.workspacePath = null
        row.attachedAt = null
      }
    },
    list: async (owner, q) => {
      this.#check()
      const rows = [...this.#files.values()]
        .filter(row => row.ownerId === owner && (q.status === undefined || row.status === q.status))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1))
      const start = q.after === undefined ? -1 : rows.findIndex(row => row.id === q.after)
      const page = rows.slice(start + 1, start + 1 + q.limit)
      return { data: page.map(row => structuredClone(row)), hasMore: rows.length > start + 1 + q.limit }
    },
    listForSession: async (owner, sessionId) => {
      this.#check()
      return [...this.#files.values()]
        .filter(row => row.ownerId === owner && row.sessionId === sessionId && row.status === 'attached' && row.attachment !== null)
        .sort((a, b) => (a.attachedAt?.getTime() ?? 0) - (b.attachedAt?.getTime() ?? 0) || (a.id < b.id ? -1 : 1))
        .map(row => structuredClone(row))
    },
    deleteForSession: async (owner, sessionId) => {
      this.#check()
      let removed = 0
      for (const [id, row] of this.#files) {
        if (row.ownerId === owner && row.sessionId === sessionId) {
          this.#files.delete(id)
          removed += 1
        }
      }
      return removed
    },
    expireStaged: async (before) => {
      this.#check()
      const expired: FileRow[] = []
      for (const [id, row] of this.#files) {
        if (row.status === 'staged' && row.createdAt.getTime() < before.getTime()) {
          this.#files.delete(id)
          expired.push(structuredClone(row))
        }
      }
      return expired
    },
    stagedIds: async (ids) => {
      this.#check()
      return new Set(ids.filter(id => this.#files.get(id)?.status === 'staged'))
    },
  }

  readonly sessions: Store['sessions'] = {
    insert: async (row) => {
      this.#check()
      this.#requireOwner(row.ownerId)
      if (this.#sessions.has(row.id)) throw new Error(`duplicate session ${row.id}`)
      this.#sessions.set(row.id, cloneRow(row))
    },
    update: async (id, owner, patch: SessionIndexPatch) => {
      this.#check()
      const row = this.#session(id, owner)
      if (row === undefined) return undefined
      const next: SessionIndexRow = cloneRow(row)
      for (const key of ['agentId', 'environmentId', 'projectId', 'dshSessionId', 'status', 'lastError', 'model', 'reasoningEffort', 'body'] as const) {
        if (patch[key] !== undefined) (next as unknown as Record<string, unknown>)[key] = patch[key]
      }
      next.updatedAt = patch.updatedAt ?? new Date()
      this.#sessions.set(id, next)
      return cloneRow(next)
    },
    mergeMetadata: async (id, owner, patch) => {
      this.#check()
      const row = this.#session(id, owner)
      if (row === undefined || row.body === null) return undefined
      const metadata: Record<string, string> = { ...row.body.metadata }
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete metadata[key]
        else metadata[key] = value
      }
      const next: SessionIndexRow = { ...cloneRow(row), body: { ...row.body, metadata }, updatedAt: new Date() }
      this.#sessions.set(id, next)
      return cloneRow(next)
    },
    get: async (id, owner) => {
      this.#check()
      const row = this.#session(id, owner)
      return row === undefined ? undefined : cloneRow(row)
    },
    delete: async (id, owner) => {
      this.#check()
      if (this.#session(id, owner) === undefined) return false
      this.#docs = this.#docs.filter(doc => doc.session_id !== id)
      return this.#sessions.delete(id)
    },
    list: async (q: SessionListQuery) => {
      this.#check()
      const after = q.cursor === undefined ? undefined : decodeSessionCursor(q.cursor)
      const rows = [...this.#sessions.values()]
        .filter(row => q.owner === 'any' || row.ownerId === q.owner)
        .filter(row => q.agentId === undefined || row.agentId === q.agentId)
        .filter(row => q.projectId === undefined || row.projectId === q.projectId)
        .filter(row => q.status === undefined || row.status === q.status)
        .filter(row => q.from === undefined || row.createdAt.getTime() >= q.from.getTime())
        .filter(row => q.to === undefined || row.createdAt.getTime() < q.to.getTime())
        .filter(row => Object.entries(q.metadata ?? {}).every(([key, value]) => row.body?.metadata[key] === value))
        .filter(row => q.withoutMetadataKey === undefined || row.body?.metadata[q.withoutMetadataKey] === undefined)
        .filter(row => after === undefined || newestFirst(row, { ...row, createdAt: after.createdAt, id: after.id }) > 0)
        .sort(newestFirst)
      const data = rows.slice(0, q.limit).map(cloneRow)
      const last = data.at(-1)
      return {
        data,
        nextCursor: rows.length > q.limit && last !== undefined ? encodeSessionCursor(last.createdAt, last.id) : null,
      }
    },
    listResumable: async () => {
      this.#check()
      return [...this.#sessions.values()]
        .filter(row => RESUMABLE_STATUSES.includes(row.status))
        .sort((a, b) => newestFirst(b, a))
        .map(cloneRow)
    },
    unused: async (owner, before) => {
      this.#check()
      return [...this.#sessions.values()]
        .filter(row => row.ownerId === owner && row.updatedAt < before && row.body !== null && !['in_progress', 'requires_action'].includes(row.status))
        .map(row => ({ id: row.id, metadata: { ...(row.body?.metadata ?? {}) } }))
    },
    ownersOf: async ids => {
      this.#check()
      const owners = new Map<string, OwnerId>()
      for (const id of ids) {
        const row = this.#sessions.get(id)
        if (row !== undefined) owners.set(id, row.ownerId)
      }
      return owners
    },
  }

  /** Audit rows written so far. */
  get auditLog(): ReadonlyArray<{ actor: OwnerId; action: string; target: string; at: Date }> {
    return this.#audit
  }

  async ensureOwner(owner: OwnerId): Promise<void> {
    this.#check()
    this.#owners.add(owner)
  }

  async audit(entry: { actor: OwnerId; action: string; target: string }): Promise<void> {
    this.#check()
    this.#audit.push({ ...entry, at: new Date() })
  }

  async close(): Promise<void> {
    this.#closed = true
  }

  #async<T>(run: () => T): Promise<T> {
    try {
      this.#check()
      return Promise.resolve(run())
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }

  #check(): void {
    if (this.failure !== undefined) throw this.failure
    if (this.#closed) throw new Error('store is closed')
  }

  #requireOwner(owner: OwnerId): void {
    if (!this.#owners.has(owner)) throw new Error(`owner ${owner} does not exist`)
  }

  #session(id: string, owner: OwnerId | 'any'): SessionIndexRow | undefined {
    const row = this.#sessions.get(id)
    return row !== undefined && (owner === 'any' || row.ownerId === owner) ? row : undefined
  }

  #collection<T extends { id: string }>(): OwnedCollection<T> {
    const entries = new Map<string, Entry<T>>()
    const owned = (owner: OwnerId, id: string) => {
      const entry = entries.get(id)
      return entry !== undefined && entry.owner === owner ? entry : undefined
    }
    const clone = (value: T): T => structuredClone(value)
    return {
      create: async (owner, value) => {
        this.#check()
        this.#requireOwner(owner)
        if (entries.has(value.id)) throw new Error(`duplicate id ${value.id}`)
        entries.set(value.id, { owner, value: clone(value), seq: this.#seq++ })
        return clone(value)
      },
      get: async (owner, id) => {
        this.#check()
        const entry = owned(owner, id)
        return entry === undefined ? undefined : clone(entry.value)
      },
      update: async (owner, id, value) => {
        this.#check()
        const entry = owned(owner, id)
        if (entry === undefined) return undefined
        entry.value = clone(value)
        return clone(value)
      },
      delete: async (owner, id) => {
        this.#check()
        if (owned(owner, id) === undefined) return false
        return entries.delete(id)
      },
      list: async (owner: OwnerId, q: ListQuery): Promise<OAIListResponse<T>> => {
        this.#check()
        let rows = [...entries.values()].filter(entry => entry.owner === owner).sort(byInsertion)
        if (q.order !== 'asc') rows.reverse()
        const cursor = q.after === undefined ? -1 : rows.findIndex(entry => entry.value.id === q.after)
        if (cursor !== -1) rows = rows.slice(cursor + 1)
        const data = rows.slice(0, q.limit).map(entry => clone(entry.value))
        return {
          object: 'list',
          data,
          first_id: data[0]?.id ?? null,
          last_id: data.at(-1)?.id ?? null,
          has_more: rows.length > q.limit,
        }
      },
    }
  }
}
