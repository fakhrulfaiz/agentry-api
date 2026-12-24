/**
 * Durable Agentry records: owners, saved agents, environment templates,
 * environments, projects, the session index, and the admin audit log.
 *
 * Every owner-scoped read and write takes the caller's `OwnerId`; a record of
 * another owner reads as absent. Items, turns, and steps are not stored here:
 * the DSH Session log is their source of truth.
 */

import type { Workflow, WorkflowRunRecord, WorkflowStepRecord, WorkflowStepStatus, WorkflowVersionRecord } from '../workflows/types.ts'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { AppToolRecord } from '../app-tools.ts'
import type { ExternalRun } from '../coding/runs.ts'
import type { AddonRecord } from '../addons/types.ts'
import type { SandboxServiceStore } from '../sandbox/services.ts'
import type { OpsSettingsStore, UnusedSession } from '../ops/store.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import type { EnvironmentRecord, EnvironmentTemplate } from '../environment-types.ts'
import type { ListQuery } from '../http.ts'
import type { KanbanCard } from '../kanban/card.ts'
import type { AgentryPreset, McpServerRecord, BotDepartment, BotProfile, OAIAgent, OAIListResponse, OAIProject, ProjectListQuery, Room, RoomMessage, RoomQueueEntry, SessionConfig, SessionStatus } from '../types.ts'
import type { ChannelBindingStore, ChannelCodeStore, ChannelConfigStore } from '../channels/types.ts'
import type { NotificationCollection } from '../notify/types.ts'
import type { PublishedCollection } from '../publish/types.ts'
import type { ReplayCollection } from '../replay/types.ts'
import type { PriceOverride, ProblemInput, ProblemKind, ProblemMatch, ProblemRow, UsageEventRow, UsageSettings } from '../usage/types.ts'

/** One row of the session index. Model-visible history stays in the DSH Session log. */
export interface SessionIndexRow {
  id: string
  ownerId: OwnerId
  agentId: string | null
  environmentId: string | null
  /** Project this chat belongs to; `null` means unfiled. */
  projectId: string | null
  dshSessionId: string
  status: SessionStatus | 'interrupted'
  lastError: string | null
  model: string
  reasoningEffort: string | null
  /** Resolved setup needed to rebuild the agent on resume; `null` for rows written before migration 0002, which cannot be resumed. */
  body: SessionConfig | null
  createdAt: Date
  updatedAt: Date
}

/** Session index fields `sessions.update` may change. `updatedAt` is set to the update time when omitted. */
export type SessionIndexPatch = Partial<Omit<SessionIndexRow, 'id' | 'ownerId' | 'createdAt'>>

/**
 * Owner-scoped records keyed by `id`.
 *
 * `list` orders by insertion time, then `id`, newest first unless `order` is
 * `asc`. `after` names the last id of the previous page; an id the owner does
 * not hold is ignored and the list starts from the beginning.
 */
export interface OwnedCollection<T extends { id: string }> {
  /**
   * Insert a record. The owner must exist (`ensureOwner`).
   * @param owner - owning principal.
   * @param value - record; `value.id` must be new.
   * @returns the stored record.
   */
  create(owner: OwnerId, value: T): Promise<T>
  /**
   * @param owner - calling principal.
   * @param id - record id.
   * @returns the record, or `undefined` when missing or owned by someone else.
   */
  get(owner: OwnerId, id: string): Promise<T | undefined>
  /**
   * Replace a record.
   * @param owner - calling principal.
   * @param id - record id.
   * @param value - full replacement.
   * @returns the stored record, or `undefined` when missing or owned by someone else.
   */
  update(owner: OwnerId, id: string, value: T): Promise<T | undefined>
  /**
   * @param owner - calling principal.
   * @param id - record id.
   * @returns whether a record of `owner` was deleted.
   */
  delete(owner: OwnerId, id: string): Promise<boolean>
  /**
   * @param owner - calling principal.
   * @param q - limit, `after`, and order.
   * @returns one page of the owner's records.
   */
  list(owner: OwnerId, q: ListQuery): Promise<OAIListResponse<T>>
}

/** Transcript lines, readable one chat at a time so other chats never push a line out of reach. */
export interface RoomMessageCollection extends OwnedCollection<RoomMessage> {
  /**
   * @param owner - calling principal.
   * @param roomId - chat the lines belong to.
   * @param limit - at most this many, the newest ones.
   * @returns the lines oldest first.
   */
  forRoom(owner: OwnerId, roomId: string, limit: number): Promise<RoomMessage[]>
}

/** Owner-scoped projects. `list` has its own status filter and cursor query; the rest matches `OwnedCollection`. */
export interface ProjectCollection extends Omit<OwnedCollection<OAIProject>, 'list'> {
  /**
   * @param q - owner, status filter, limit, `after` id, and order.
   * @returns one page of the owner's projects, newest first unless `order` is `asc`.
   */
  list(q: ProjectListQuery): Promise<OAIListResponse<OAIProject>>
  /**
   * @param owner - calling principal.
   * @param id - project id.
   * @returns how many of the owner's sessions belong to the project; `0` when missing or foreign.
   */
  countSessions(owner: OwnerId, id: string): Promise<number>
}

/**
 * Session index filters. Rows are ordered by `createdAt`, then `id`, newest
 * first. `from` is inclusive and `to` exclusive; `cursor` is the `nextCursor`
 * of the previous page.
 */
export interface SessionListQuery {
  owner: OwnerId | 'any'
  agentId?: string
  /** `null` keeps only unfiled sessions; `undefined` keeps every session. */
  projectId?: string | null
  status?: string
  from?: Date
  to?: Date
  /** Keep only sessions whose metadata has every one of these keys with these values. */
  metadata?: Record<string, string>
  /** Keep only sessions whose metadata does not have this key. */
  withoutMetadataKey?: string
  cursor?: string
  limit: number
}

/** DSH attachment reference stored on an attached file, as JSON. */
export type FileAttachmentSnapshot =
  /** A normalized raster stored with `saveImage`. */
  | { kind: 'image'; ref: ImageAttachmentRef }
  /** Verbatim bytes stored with `saveFileStream`. */
  | { kind: 'file'; ref: FileAttachmentRef }

/** One uploaded file. `staged` bytes live in the staging `FileStore`; `attached` bytes live in the DSH attachment store. */
export interface FileRow {
  /** `file_<random>`. */
  id: string
  ownerId: OwnerId
  /** Sanitized leaf name; never a path. */
  name: string
  /** Server-decided media type (magic bytes for rasters, extension allow-list otherwise). */
  mediaType: string
  /** Exact byte length of the upload. */
  bytes: number
  /** Hex sha256 of the uploaded bytes. */
  sha256: string
  status: 'staged' | 'attached'
  /** Session the file was attached to; `null` while staged. */
  sessionId: string | null
  /** DSH reference after attach; `null` while staged. */
  attachment: FileAttachmentSnapshot | null
  /** Path of the workspace copy relative to the session workspace (`uploads/<name>`); `null` while staged. */
  workspacePath: string | null
  createdAt: Date
  attachedAt: Date | null
}

/** What `files.markAttached` records once the DSH object and the workspace copy exist. */
export interface FileAttachedPatch {
  attachment: FileAttachmentSnapshot
  workspacePath: string
}

/** Uploaded-file records. Every method is owner-scoped except the sweep helpers. */
export interface FileCollection {
  /**
   * @param row - new `staged` row; its owner must exist and `id` must be new.
   */
  insert(row: FileRow): Promise<void>
  /**
   * @param id - file id.
   * @param owner - calling principal.
   * @returns the row, or `undefined` when missing or owned by someone else.
   */
  get(id: string, owner: OwnerId): Promise<FileRow | undefined>
  /**
   * @param owner - calling principal.
   * @param ids - file ids.
   * @returns the rows of `owner` among `ids`, in no particular order; unknown and foreign ids are absent.
   */
  getMany(owner: OwnerId, ids: readonly string[]): Promise<FileRow[]>
  /**
   * Page of the owner's files, newest first (`created_at`, then `id`).
   * @param owner - calling principal.
   * @param q - `after` is the last id of the previous page (an id the owner does not hold starts from the top); `limit` is the page size; `status` keeps one status.
   * @returns up to `limit` rows and whether more follow.
   */
  list(owner: OwnerId, q: { after?: string; limit: number; status?: FileRow['status'] }): Promise<{ data: FileRow[]; hasMore: boolean }>
  /**
   * Remove a `staged` row.
   * @param id - file id.
   * @param owner - calling principal.
   * @returns the removed row; `'attached'` when the row exists but is attached (nothing removed); `undefined` when missing or foreign.
   */
  deleteStaged(id: string, owner: OwnerId): Promise<FileRow | 'attached' | undefined>
  /**
   * @param owner - calling principal.
   * @returns total bytes of the owner's `staged` rows.
   */
  stagedBytes(owner: OwnerId): Promise<number>
  /**
   * Atomically move `ids` from `staged` to `attached` for `sessionId`. All or none: when any id is
   * missing, foreign, or not `staged` (for example claimed by a concurrent send), nothing changes.
   * @param owner - calling principal.
   * @param ids - distinct file ids.
   * @param sessionId - session the files are attached to.
   * @returns the claimed rows in `ids` order, or `undefined` when the claim failed.
   */
  claim(owner: OwnerId, ids: readonly string[], sessionId: string): Promise<FileRow[] | undefined>
  /**
   * Record the DSH object and workspace copy of a claimed row.
   * @param id - file id.
   * @param owner - calling principal.
   * @param patch - attachment reference and workspace path.
   */
  markAttached(id: string, owner: OwnerId, patch: FileAttachedPatch): Promise<void>
  /**
   * Return claimed rows to `staged` and clear their attach fields, after a send failed before the message was queued.
   * @param owner - calling principal.
   * @param ids - file ids; rows that are not `attached` are left alone.
   */
  release(owner: OwnerId, ids: readonly string[]): Promise<void>
  /**
   * @param owner - calling principal.
   * @param sessionId - session id.
   * @returns the owner's `attached` rows of the session that carry a DSH reference.
   */
  listForSession(owner: OwnerId, sessionId: string): Promise<FileRow[]>
  /**
   * Remove the rows of a removed session. DSH objects are content-addressed and stay.
   * @param owner - calling principal.
   * @param sessionId - session id.
   * @returns how many rows were removed.
   */
  deleteForSession(owner: OwnerId, sessionId: string): Promise<number>
  /**
   * Remove `staged` rows created before `before`, for every owner.
   * @param before - cutoff.
   * @returns the removed rows, so the caller can remove their bytes.
   */
  expireStaged(before: Date): Promise<FileRow[]>
  /**
   * @param ids - file ids, any owner.
   * @returns the subset that exists as `staged` rows.
   */
  stagedIds(ids: readonly string[]): Promise<Set<string>>
}

/** Agentry's durable storage. Rejections mean the backing database failed, except `InvalidCursorError`. */
/** Where an installed skill applies: the owner's library, or one saved agent. */
export type SkillScope = 'library' | 'agent' | 'project'
/** How a skill was installed. */
export type SkillSource = 'upload' | 'github' | 'editor' | 'chat'
/** GitHub provenance of an imported skill. */
export interface SkillOrigin {
  repo: string
  path: string
  ref: string
  /** Resolved commit sha the files came from. */
  commit: string
}

/** A reviewed correction waiting beside a learned skill's applied body. */
export interface SkillPatch {
  body: string
  reason: string
  /** Epoch seconds. */
  created_at: number
}

/** One installed skill; its files live on disk under the plugin's `skills.dir`. */
export interface SkillRow {
  /** `skill_` plus 32 hex characters. */
  id: string
  owner: OwnerId
  scope: SkillScope
  /** Saved agent id when `scope` is `agent`; otherwise null. */
  agent_id: string | null
  /** Project id when `scope` is `project`; otherwise null. Tests may omit it. */
  project_id?: string | null
  name: string
  description: string
  source: SkillSource
  origin: SkillOrigin | null
  content_hash: string
  has_scripts: boolean
  status: 'pending_review' | 'active'
  /** The chat a learned skill (`source: 'chat'`) was proposed from. Postgres always returns it; tests may omit it. */
  source_session_id?: string | null
  /** How many sessions loaded the skill. Postgres always returns it; tests may omit it. */
  used_count?: number
  /** Phase 3: a reviewed correction waits here next to the applied body. Tests may omit it. */
  pending_patch?: SkillPatch
  /** Phase 3: a locked skill gets no patch proposals and accepts no patch or rollback. Tests may omit it. */
  locked?: boolean
  /** Phase 3: the curator never archives a pinned skill. Tests may omit it. */
  pinned?: boolean
  /** Phase 3: `stale` after 30 days unused, `archived` after 90 (never loaded). Tests may omit it (active). */
  lifecycle?: SkillLifecycle
  /** Epoch seconds of the last load of a learned skill; null when never loaded. Tests may omit it. */
  last_used_at?: number | null
  /** Phase 3: names of learned skills that approving this merge proposal archives. */
  merge_sources?: string[] | null
  /** Epoch seconds. */
  created_at: number
  /** Epoch seconds. */
  updated_at: number
}

/** Learned-skill lifecycle (the curator moves a skill along it). */
export type SkillLifecycle = 'active' | 'stale' | 'archived'

/** A second skill with the same (owner, name). */
export class SkillNameTakenError extends Error {
  constructor(name: string) {
    super(`a skill named "${name}" already exists`)
    this.name = 'SkillNameTakenError'
  }
}

/** Installed skills, owner-scoped. */
export interface SkillCollection {
  /** @throws SkillNameTakenError when the owner already has a skill with that name. */
  insert(row: SkillRow): Promise<void>
  get(id: string, owner: OwnerId): Promise<SkillRow | undefined>
  /** @returns the owner's rows matching every given filter, oldest first. */
  list(owner: OwnerId, filter?: { scope?: SkillScope; agentId?: string; projectId?: string; status?: SkillRow['status'] }): Promise<SkillRow[]>
  /** @returns the updated row, or `undefined` when missing or foreign. */
  update(id: string, owner: OwnerId, patch: Partial<Pick<SkillRow, 'description' | 'content_hash' | 'has_scripts' | 'status' | 'origin' | 'updated_at' | 'scope' | 'agent_id' | 'locked' | 'pinned' | 'lifecycle' | 'last_used_at'>> & { pending_patch?: SkillPatch | null; merge_sources?: string[] | null }): Promise<SkillRow | undefined>
  /**
   * Add one to the skill's `used_count` and set `last_used_at` to `at` (epoch seconds, default now); a stale
   * skill becomes active again, an archived one stays archived. @returns false when the skill is missing or foreign.
   */
  countUse(id: string, owner: OwnerId, at?: number): Promise<boolean>
  /** @returns the removed row, or `undefined` when missing or foreign. */
  delete(id: string, owner: OwnerId): Promise<SkillRow | undefined>
  /**
   * Remove every owner's `pending_review` rows last updated before `cutoff` (epoch seconds).
   * Rows with `source = 'chat'` (self-learning proposals) wait for `chatCutoff` instead.
   */
  deleteStagedBefore(cutoff: number, chatCutoff?: number): Promise<SkillRow[]>
}

/** How a learned skill version reached the agent. */
export type SkillVersionSource = 'learned' | 'edited' | 'rollback'

/** One applied version of a learned skill; history is append-only. */
export interface SkillVersionRow {
  id: string
  owner: OwnerId
  skill_id: string
  version: number
  body: string
  description: string
  source: SkillVersionSource
  /** Epoch seconds. */
  created_at: number
}

/** Applied versions of learned skills, owner-scoped; deleting a skill deletes its history. */
export interface SkillVersionCollection {
  insert(row: SkillVersionRow): Promise<void>
  get(owner: OwnerId, skillId: string, version: number): Promise<SkillVersionRow | undefined>
  /** @returns the versions of the owner's skill, oldest first. */
  list(owner: OwnerId, skillId: string): Promise<SkillVersionRow[]>
  /** @returns how many versions were removed. */
  deleteForSkill(owner: OwnerId, skillId: string): Promise<number>
}

/** What a learning agent keeps: a fact about the user (`user`) or about their work (`work`). */
export type AgentNoteKind = 'user' | 'work'

/** One note of a saved agent (`agent_notes`). */
export interface AgentNoteRow {
  /** `note_` plus 32 hex characters. */
  id: string
  owner: OwnerId
  agent_id: string
  kind: AgentNoteKind
  content: string
  status: 'pending_review' | 'active'
  /** The chat the note was learned in; null for a note the owner wrote. */
  source_session_id: string | null
  /** The active note of this agent that approving this one replaces; absent or null for an ordinary note. */
  replaces?: string | null
  /** Epoch seconds. */
  created_at: number
  /** Epoch seconds. */
  updated_at: number
}

/** The latest version of an app (`show_app`) the person edited by hand; the agent's later `show_app` call replaces it. */
export interface AppEditRow {
  owner: OwnerId
  sessionId: string
  appId: string
  title: string
  kind: 'app' | 'slides' | 'page' | 'doc' | 'sheet' | 'deck'
  html: string
  /** Epoch milliseconds of the save. */
  createdAtMs: number
}

/** App edits by chat, owner-scoped; one row per app (the newest), deleted with the chat. */
export interface AppEditCollection {
  /** Insert or replace the app's edit. */
  put(row: AppEditRow): Promise<void>
  get(owner: OwnerId, sessionId: string, appId: string): Promise<AppEditRow | undefined>
  list(owner: OwnerId, sessionId: string): Promise<AppEditRow[]>
}

/** Notes of saved agents, owner-scoped. Deleting an agent deletes its notes. */
export interface AgentNoteCollection {
  insert(row: AgentNoteRow): Promise<void>
  get(owner: OwnerId, agentId: string, id: string): Promise<AgentNoteRow | undefined>
  /** @returns the agent's notes, newest first. */
  list(owner: OwnerId, agentId: string, filter?: { status?: AgentNoteRow['status'] }): Promise<AgentNoteRow[]>
  /** @returns the updated row, or `undefined` when missing or foreign. */
  update(owner: OwnerId, agentId: string, id: string, patch: Partial<Pick<AgentNoteRow, 'content' | 'status' | 'updated_at' | 'kind' | 'replaces'>>): Promise<AgentNoteRow | undefined>
  /** @returns whether a note was removed. */
  delete(owner: OwnerId, agentId: string, id: string): Promise<boolean>
  /** @returns how many notes were removed. */
  deleteAll(owner: OwnerId, agentId: string): Promise<number>
  /** @returns pending note counts by agent id (agents with none are absent). */
  pendingByAgent(owner: OwnerId): Promise<Record<string, number>>
}

/** One sealed owner secret; `sealed` is opened only by `OwnerSecrets`. */
export interface SecretRow {
  sealed: string
  last4: string
  /** Vault note and grants; `{}` for connector keys. */
  meta: Record<string, unknown>
  /** Epoch seconds. */
  created_at: number
  /** Epoch seconds. */
  updated_at: number
}

/** Sealed per-owner secrets, keyed by (owner, name). */
export interface SecretCollection {
  get(owner: OwnerId, name: string): Promise<SecretRow | undefined>
  /** Insert or replace; `created_at` is kept on replace. */
  put(owner: OwnerId, name: string, value: { sealed: string; last4: string; meta?: Record<string, unknown> }): Promise<SecretRow>
  /** Rows whose name starts with `prefix`, most recently updated first. */
  list(owner: OwnerId, prefix: string): Promise<Array<SecretRow & { name: string }>>
  /** Replace a row's meta. @returns false when the row does not exist. */
  setMeta(owner: OwnerId, name: string, meta: Record<string, unknown>): Promise<boolean>
  /** @returns true when a row was removed. */
  delete(owner: OwnerId, name: string): Promise<boolean>
}

/** One agent library source of an owner: a label and a GitHub folder or gist link (`/agents/library/sources`). */
export interface LibrarySource {
  id: string
  object: 'library.source'
  label: string
  url: string
  /** Epoch seconds. */
  created_at: number
}

/** Runs of external coding agents a session delegated to (`coding/runs.ts`). */
export interface ExternalRunCollection {
  /** Insert or replace by id; the session must exist. */
  put(owner: OwnerId, run: ExternalRun): Promise<void>
  /** @returns the session's runs of `owner`, oldest first. */
  list(owner: OwnerId, sessionId: string): Promise<ExternalRun[]>
  /** Mark every run still `running` as `interrupted` (the API restarted while it ran); @returns how many. */
  interruptRunning(): Promise<number>
}

/** One stored chat message of an agent that learns. */
export interface RecallRow {
  session_id: string
  seq: number
  role: 'user' | 'assistant'
  text: string
  /** Epoch seconds. */
  created_at: number
}

/** Recall index and curator bookkeeping, always scoped by owner and agent. */
export interface LearningDataCollection {
  /** Append messages to the chat's index. */
  indexMessages(owner: OwnerId, agentId: string, sessionId: string, messages: ReadonlyArray<{ role: 'user' | 'assistant'; text: string }>): Promise<void>
  /** Best matching message per chat, ranked, at most `limit` chats. */
  searchSessions(owner: OwnerId, agentId: string, query: string, limit: number, excludeSessionId?: string): Promise<RecallRow[]>
  /** Matching messages of one chat, best first. */
  searchWithin(owner: OwnerId, agentId: string, sessionId: string, query: string, limit: number): Promise<RecallRow[]>
  /** Messages with `seq` within `radius` of `seq`, in order. */
  window(owner: OwnerId, agentId: string, sessionId: string, seq: number, radius: number): Promise<RecallRow[]>
  /** The first or last `count` messages of a chat, in order, and how many it has. */
  edge(owner: OwnerId, agentId: string, sessionId: string, which: 'head' | 'tail', count: number): Promise<{ rows: RecallRow[]; total: number }>
  /** First user message of each chat (its title) and its first timestamp. */
  headers(owner: OwnerId, agentId: string, sessionIds: readonly string[]): Promise<Map<string, { title: string; at: number }>>
  deleteSession(owner: OwnerId, sessionId: string): Promise<void>
  deleteAgent(owner: OwnerId, agentId: string): Promise<void>
  getCurator(owner: OwnerId, agentId: string): Promise<{ last_run_at: number | null; proposals: number }>
  putCurator(owner: OwnerId, agentId: string, state: { last_run_at: number; proposals: number }): Promise<void>
}

/** Self-learning counters, proposals, audit and review log, always scoped by owner and agent. */
export interface LearningLedgerCollection {
  getState(owner: OwnerId, agentId: string, kind: string, key: string): Promise<unknown>
  /** Read, change and write one document in a single step (a row lock in Postgres). */
  mutateState(owner: OwnerId, agentId: string, kind: string, key: string, change: (current: unknown) => unknown): Promise<unknown>
  listState(owner: OwnerId, agentId: string, kind: string): Promise<unknown[]>
  appendAudit(owner: OwnerId, agentId: string, entry: { at: number; action: string; actor?: string | undefined; proposal_id?: string | undefined; detail?: unknown }): Promise<void>
  recordReview(owner: OwnerId, agentId: string, entry: { at: number; input_tokens: number; output_tokens: number; outcome: 'decision' | 'failed' }): Promise<void>
  /** Reviews since `dayStart` and since `monthStart` (unix seconds) and the month's tokens, all of the owner's agents. */
  reviewTotals(owner: OwnerId, dayStart: number, monthStart: number): Promise<{ day_reviews: number; month_reviews: number; month_tokens: number }>
  reviewsByAgent(owner: OwnerId, monthStart: number): Promise<Array<{ agent_id: string; reviews: number; input_tokens: number; output_tokens: number }>>
  /** The newest audit lines of one action for one owner + agent, newest first. */
  listAudit(owner: OwnerId, agentId: string, action: string, limit: number): Promise<Array<{ at: number; detail: unknown }>>
  deleteAgent(owner: OwnerId, agentId: string): Promise<void>
}

/** The usage ledger, owner price overrides and spending limits. Every call is owner scoped. */
export interface UsageCollection {
  /** Insert one event; a repeat of the same (owner, session, turn) is ignored. @returns whether a row was added. */
  record(row: UsageEventRow): Promise<boolean>
  /** Events with `from <= at < to`, oldest first. */
  list(owner: OwnerId, from: number, to: number): Promise<UsageEventRow[]>
  /** Priced USD since `from`, optionally for one bot or one agent. Unpriced turns count nothing. */
  spend(owner: OwnerId, from: number, scope?: { botId?: string; agentId?: string }): Promise<number>
  /** Every (model, provider) the owner has recorded. */
  models(owner: OwnerId): Promise<Array<{ model: string; provider: string }>>
  /** Delete events older than `before`. @returns the number deleted. */
  prune(before: number): Promise<number>
  getSettings(owner: OwnerId): Promise<UsageSettings>
  putSettings(owner: OwnerId, settings: UsageSettings): Promise<void>
  listPrices(owner: OwnerId): Promise<PriceOverride[]>
  putPrice(owner: OwnerId, price: PriceOverride): Promise<void>
  deletePrice(owner: OwnerId, model: string): Promise<void>
}

/** Problems for the Inbox and Overview. Every call is owner scoped except `openOfKind` and `prune`. */
export interface ProblemCollection {
  /** Create the open problem for (kind, key), or update the open one's title, detail and data. */
  upsertOpen(owner: OwnerId, input: ProblemInput, at: number): Promise<ProblemRow>
  /** Newest first; `open` hides dismissed and resolved. */
  list(owner: OwnerId, state: 'open' | 'all'): Promise<ProblemRow[]>
  get(owner: OwnerId, id: string): Promise<ProblemRow | undefined>
  /** Mark dismissed (an already closed problem is returned unchanged). */
  dismiss(owner: OwnerId, id: string, at: number): Promise<ProblemRow | undefined>
  /** Close the matching open problems. @returns how many were closed. */
  resolve(owner: OwnerId, match: ProblemMatch, at: number): Promise<number>
  /** Open problems of these kinds, all owners (for the sweep). */
  openOfKind(kinds: readonly ProblemKind[]): Promise<ProblemRow[]>
  /** Delete problems closed before `before`. */
  prune(before: number): Promise<number>
}

/** Saved graph snapshots of one workflow, newest first. */
export interface WorkflowVersionCollection {
  insert(owner: OwnerId, version: WorkflowVersionRecord): Promise<void>
  get(owner: OwnerId, workflowId: string, id: string): Promise<WorkflowVersionRecord | undefined>
  list(owner: OwnerId, workflowId: string): Promise<WorkflowVersionRecord[]>
  /** Keep `keep` versions, dropping automatic ones first, oldest first. */
  prune(owner: OwnerId, workflowId: string, keep: number): Promise<void>
}

export interface WorkflowRunCollection {
  /** Insert a run. A repeated `idempotency_key` of the same workflow returns the first run with `created: false`. */
  insert(owner: OwnerId, run: WorkflowRunRecord): Promise<{ run: WorkflowRunRecord; created: boolean }>
  get(owner: OwnerId, id: string): Promise<WorkflowRunRecord | undefined>
  update(owner: OwnerId, run: WorkflowRunRecord): Promise<WorkflowRunRecord | undefined>
  /** Newest first; `before` is a run id and pages past it. */
  list(owner: OwnerId, workflowId: string, query: { limit: number; before?: string }): Promise<WorkflowRunRecord[]>
  /** Unfinished runs of every owner, oldest first (for recovery). */
  active(): Promise<Array<{ owner: OwnerId; run: WorkflowRunRecord }>>
  /** The newest scheduled run of one trigger node. */
  lastScheduled(owner: OwnerId, workflowId: string, triggerNodeId: string): Promise<WorkflowRunRecord | undefined>
  /** How many finished runs started before `before`. The newest scheduled run of a trigger does not count: the schedule goes on from it. */
  countFinished(owner: OwnerId, before: Date): Promise<number>
  /** Delete those runs with their steps. @returns how many runs went. */
  deleteFinished(owner: OwnerId, before: Date): Promise<number>
}

export interface WorkflowStepCollection {
  insert(owner: OwnerId, step: WorkflowStepRecord): Promise<void>
  /** Steps still `running`, of every owner (for recovery). */
  running(): Promise<Array<{ owner: OwnerId; step: WorkflowStepRecord }>>
  get(owner: OwnerId, id: string): Promise<WorkflowStepRecord | undefined>
  /** A run's steps, oldest first. */
  forRun(owner: OwnerId, runId: string): Promise<WorkflowStepRecord[]>
  /** Merge `patch` only while the step is in one of `from`; atomic, so one of two racing calls wins. */
  transition(owner: OwnerId, id: string, from: readonly WorkflowStepStatus[], patch: Partial<WorkflowStepRecord>): Promise<WorkflowStepRecord | undefined>
}

/** What a model is for: chat unless said otherwise. A decision model only answers a workflow's Decide step. */
export type ModelKind = 'chat' | 'decision' | 'embedding'

export interface ModelKindCollection {
  /** The models that are not chat models, by id. */
  all(): Promise<Record<string, Exclude<ModelKind, 'chat'>>>
  /** Sets kinds by model id; `chat` removes the row. */
  set(kinds: Record<string, ModelKind>): Promise<void>
  /** Drops the kinds of models that are gone. */
  forget(models: string[]): Promise<void>
}

export interface Store {
  /**
   * Record an owner. Idempotent.
   * @param owner - authenticated owner id.
   */
  ensureOwner(owner: OwnerId): Promise<void>
  /** Owners with a scheduled, ready or running kanban card (for the dispatcher's tick). */
  kanbanOwners(): Promise<OwnerId[]>
  /** Bots whose presence is `working`, of every owner (after a restart none of them is). */
  workingBots(): Promise<Array<{ owner: OwnerId; id: string }>>
  agents: OwnedCollection<OAIAgent>
  /** Social layer of bots; the bot's setup itself lives in `agents`. */
  bots: OwnedCollection<BotProfile>
  botDepartments: OwnedCollection<BotDepartment>
  /** The owner's own Agentry presets (`tool-presets.ts`); shipped ones live in config. */
  agentryPresets: OwnedCollection<AgentryPreset>
  /** The owner's MCP server registry (`mcp-servers.ts`). */
  mcpServers: OwnedCollection<McpServerRecord>
  /** Programs that bring chat tools and workflow nodes (`addons/`). */
  addons: OwnedCollection<AddonRecord>
  kanbanCards: OwnedCollection<KanbanCard>
  workflows: OwnedCollection<Workflow>
  workflowVersions: WorkflowVersionCollection
  workflowRuns: WorkflowRunCollection
  workflowSteps: WorkflowStepCollection
  /** Workflows of every owner (for the schedule tick). */
  allWorkflows(): Promise<Array<{ owner: OwnerId; workflow: Workflow }>>
  /** Delete a workflow with its versions, runs and steps. */
  deleteWorkflowData(owner: OwnerId, workflowId: string): Promise<void>
  /** Rooms, their durable transcript, and the follow-up queue. */
  rooms: OwnedCollection<Room>
  roomMessages: RoomMessageCollection
  roomQueue: OwnedCollection<RoomQueueEntry>
  templates: OwnedCollection<EnvironmentTemplate>
  environments: OwnedCollection<EnvironmentRecord>
  projects: ProjectCollection
  files: FileCollection
  skills: SkillCollection
  /** Append-only applied versions of learned skills. */
  skillVersions: SkillVersionCollection
  agentNotes: AgentNoteCollection
  /** Apps the person edited by hand in the canvas. */
  appEdits: AppEditCollection
  /** Recall index and curator state for agents that learn. */
  learningData: LearningDataCollection
  /** Self-learning counters, proposals, audit and review log. */
  learningLedger: LearningLedgerCollection
  secrets: SecretCollection
  librarySources: OwnedCollection<LibrarySource>
  /** The owner's stored app wrapper tools (`app-tools.ts`). */
  appTools: OwnedCollection<AppToolRecord>
  channelBindings: ChannelBindingStore
  channelCodes: ChannelCodeStore
  channelConfigs: ChannelConfigStore
  /** The sandbox services this server is connected to, and which sandbox is on which. */
  sandboxServices: SandboxServiceStore
  /** Auto-delete, logs, tracing and metrics settings. */
  opsSettings: OpsSettingsStore
  /** Answers a small query, and says which database it is and how large. */
  databaseInfo(): Promise<{ name: string; bytes: number }>
  /**
   * Chat SDK state adapter kept by this store itself (the SQLite store); `undefined` for Postgres, whose channel
   * runtime opens its own pool state. Typed `unknown` so this file does not import the Chat SDK.
   */
  channelState?: (keyPrefix: string) => unknown
  externalRuns: ExternalRunCollection
  /** What each configured model is for; chat models have no row. */
  modelKinds: ModelKindCollection
  /** Usage ledger, prices and limits. */
  usage: UsageCollection
  /** Problems shown in the Inbox. */
  problems: ProblemCollection
  /** Notifier settings per owner. */
  notifications: NotificationCollection
  /** Sites published with `publish_site`. */
  published: PublishedCollection
  /** Screen recordings of bot turns. */
  replays: ReplayCollection
  sessions: {
    /**
     * @param row - new index row; its owner must exist.
     */
    insert(row: SessionIndexRow): Promise<void>
    /**
     * @param id - session id.
     * @param owner - calling principal, or `'any'` for internal and admin callers.
     * @param patch - changed fields.
     * @returns the updated row, or `undefined` when missing or owned by someone else.
     */
    update(id: string, owner: OwnerId | 'any', patch: SessionIndexPatch): Promise<SessionIndexRow | undefined>
    /**
     * Merge keys into the session's stored metadata in one atomic step, so two
     * concurrent merges cannot drop each other's keys.
     * @param id - session id.
     * @param owner - calling principal, or `'any'`.
     * @param patch - keys to set; a `null` value deletes the key.
     * @returns the updated row, or `undefined` when missing, owned by someone else, or without a stored setup.
     */
    mergeMetadata(id: string, owner: OwnerId | 'any', patch: Record<string, string | null>): Promise<SessionIndexRow | undefined>
    /**
     * @param id - session id.
     * @param owner - calling principal, or `'any'`.
     * @returns the row, or `undefined` when missing or owned by someone else.
     */
    get(id: string, owner: OwnerId | 'any'): Promise<SessionIndexRow | undefined>
    /**
     * @param id - session id.
     * @param owner - calling principal, or `'any'`.
     * @returns whether a row was deleted.
     */
    delete(id: string, owner: OwnerId | 'any'): Promise<boolean>
    /**
     * @param q - filters and page cursor.
     * @returns one page, newest first, and the cursor of the next page or `null` on the last page.
     * @throws InvalidCursorError when `q.cursor` was not produced by this store.
     */
    list(q: SessionListQuery): Promise<{ data: SessionIndexRow[]; nextCursor: string | null }>
    /**
     * @returns rows of every owner whose status is `in_progress` or `requires_action`, oldest first.
     */
    listResumable(): Promise<SessionIndexRow[]>
    /** The owner's chats without a change since `before`, oldest first; none that runs or waits for an answer. */
    unused(owner: OwnerId, before: Date): Promise<UnusedSession[]>
    /**
     * @param ids - session ids to look up.
     * @returns owner by id for the ids that exist; unknown ids are absent. An empty input returns an empty map.
     */
    ownersOf(ids: readonly string[]): Promise<Map<string, OwnerId>>
  }
  /**
   * Append one admin audit row stamped with the current time.
   * @param entry - acting owner, action name, and target id.
   */
  audit(entry: { actor: OwnerId; action: string; target: string }): Promise<void>
  /** Release connections. Later calls reject. */
  close(): Promise<void>
}

/** Statuses `listResumable` returns. */
export const RESUMABLE_STATUSES: readonly string[] = ['in_progress', 'requires_action']

/** A session list cursor that this store did not produce. Maps to HTTP 400. */
export class InvalidCursorError extends Error {
  /** @param cursor - rejected cursor text. */
  constructor(cursor: string) {
    super(`invalid cursor: ${cursor}`)
    this.name = 'InvalidCursorError'
  }
}

/** The backing database rejected a call. Maps to HTTP 503 `store_unavailable`. */
export class StoreUnavailableError extends Error {
  /** @param cause - the rejection from the store implementation. */
  constructor(cause: unknown) {
    super(`agents store unavailable: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
    this.name = 'StoreUnavailableError'
  }
}

/**
 * Encode a session list cursor: base64 of `<createdAt ISO>|<id>`.
 * @param createdAt - `createdAt` of the last row on the page.
 * @param id - `id` of that row.
 * @returns opaque cursor text.
 */
export function encodeSessionCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`, 'utf8').toString('base64')
}

/**
 * Decode a cursor from `encodeSessionCursor`.
 * @param cursor - opaque cursor text.
 * @returns the row position the next page starts after.
 * @throws InvalidCursorError when the text is not such a cursor.
 */
export function decodeSessionCursor(cursor: string): { createdAt: Date; id: string } {
  const text = Buffer.from(cursor, 'base64').toString('utf8')
  const bar = text.indexOf('|')
  const createdAt = new Date(bar === -1 ? Number.NaN : text.slice(0, bar))
  const id = text.slice(bar + 1)
  if (bar === -1 || Number.isNaN(createdAt.getTime()) || id === '' || encodeSessionCursor(createdAt, id) !== cursor) {
    throw new InvalidCursorError(cursor)
  }
  return { createdAt, id }
}

/**
 * Wrap a promise-returning method so any rejection other than
 * `InvalidCursorError` becomes `StoreUnavailableError`.
 * @param call - store method bound to its receiver.
 * @returns the guarded method.
 */
function guard<A extends unknown[], R>(call: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return async (...args: A) => {
    try {
      return await call(...args)
    } catch (error: unknown) {
      if (error instanceof InvalidCursorError || error instanceof StoreUnavailableError || error instanceof SkillNameTakenError) throw error
      throw new StoreUnavailableError(error)
    }
  }
}

/**
 * Guard every method of a collection.
 * @param collection - owner-scoped collection.
 * @returns the same collection with outage rejections normalized.
 */
function guardCollection<T extends { id: string }>(collection: OwnedCollection<T>): OwnedCollection<T> {
  return {
    create: guard(collection.create.bind(collection)),
    get: guard(collection.get.bind(collection)),
    update: guard(collection.update.bind(collection)),
    delete: guard(collection.delete.bind(collection)),
    list: guard(collection.list.bind(collection)),
  }
}

/**
 * Guard every method of the project collection.
 * @param projects - project collection.
 * @returns the same collection with outage rejections normalized.
 */
function guardProjects(projects: ProjectCollection): ProjectCollection {
  return {
    create: guard(projects.create.bind(projects)),
    get: guard(projects.get.bind(projects)),
    update: guard(projects.update.bind(projects)),
    delete: guard(projects.delete.bind(projects)),
    list: guard(projects.list.bind(projects)),
    countSessions: guard(projects.countSessions.bind(projects)),
  }
}

/**
 * Guard every method of the file collection.
 * @param files - file collection.
 * @returns the same collection with outage rejections normalized.
 */
function guardFiles(files: FileCollection): FileCollection {
  return {
    insert: guard(files.insert.bind(files)),
    get: guard(files.get.bind(files)),
    getMany: guard(files.getMany.bind(files)),
    deleteStaged: guard(files.deleteStaged.bind(files)),
    stagedBytes: guard(files.stagedBytes.bind(files)),
    claim: guard(files.claim.bind(files)),
    markAttached: guard(files.markAttached.bind(files)),
    release: guard(files.release.bind(files)),
    listForSession: guard(files.listForSession.bind(files)),
    list: guard(files.list.bind(files)),
    deleteForSession: guard(files.deleteForSession.bind(files)),
    expireStaged: guard(files.expireStaged.bind(files)),
    stagedIds: guard(files.stagedIds.bind(files)),
  }
}

/**
 * Guard every method of the skill collection; `SkillNameTakenError` passes through.
 * @param skills - skill collection.
 * @returns the same collection with outage rejections normalized.
 */
function guardSkills(skills: SkillCollection): SkillCollection {
  return {
    insert: guard(skills.insert.bind(skills)),
    get: guard(skills.get.bind(skills)),
    list: guard(skills.list.bind(skills)),
    update: guard(skills.update.bind(skills)),
    delete: guard(skills.delete.bind(skills)),
    deleteStagedBefore: guard(skills.deleteStagedBefore.bind(skills)),
    countUse: guard(skills.countUse.bind(skills)),
  }
}

/** Guard the skill-version collection the same way as skills. */
/** Guards every method of a collection whose members are all async functions. */
function guardAll<T extends object>(collection: T): T {
  return Object.fromEntries(
    Object.entries(collection).map(([key, method]) => [key, guard((method as (...args: never[]) => Promise<unknown>).bind(collection))]),
  ) as T
}

function guardSkillVersions(versions: SkillVersionCollection): SkillVersionCollection {
  return {
    insert: guard(versions.insert.bind(versions)),
    get: guard(versions.get.bind(versions)),
    list: guard(versions.list.bind(versions)),
    deleteForSkill: guard(versions.deleteForSkill.bind(versions)),
  }
}

/**
 * View of `store` whose rejections are `StoreUnavailableError` (or
 * `InvalidCursorError`), so a route handler can answer 503 without knowing
 * the implementation's error types.
 * @param store - Postgres store or a test fake.
 * @returns the guarded view; `close` is passed through unchanged.
 */
export function guardStore(store: Store): Store {
  const sessions = store.sessions
  return {
    ensureOwner: guard(store.ensureOwner.bind(store)),
    kanbanOwners: guard(store.kanbanOwners.bind(store)),
    workingBots: guard(store.workingBots.bind(store)),
    agents: guardCollection(store.agents),
    bots: guardCollection(store.bots),
    botDepartments: guardCollection(store.botDepartments),
    agentryPresets: guardCollection(store.agentryPresets),
    mcpServers: guardCollection(store.mcpServers),
    addons: guardCollection(store.addons),
    kanbanCards: guardCollection(store.kanbanCards),
    workflows: guardCollection(store.workflows),
    workflowVersions: guardAll(store.workflowVersions),
    workflowRuns: guardAll(store.workflowRuns),
    workflowSteps: guardAll(store.workflowSteps),
    allWorkflows: guard(store.allWorkflows.bind(store)),
    deleteWorkflowData: guard(store.deleteWorkflowData.bind(store)),
    rooms: guardCollection(store.rooms),
    roomMessages: {
      ...guardCollection(store.roomMessages),
      forRoom: guard(store.roomMessages.forRoom.bind(store.roomMessages)),
    },
    roomQueue: guardCollection(store.roomQueue),
    templates: guardCollection(store.templates),
    environments: guardCollection(store.environments),
    librarySources: guardCollection(store.librarySources),
    appTools: guardCollection(store.appTools),
    channelBindings: {
      list: guard(store.channelBindings.list.bind(store.channelBindings)),
      find: guard(store.channelBindings.find.bind(store.channelBindings)),
      bind: guard(store.channelBindings.bind.bind(store.channelBindings)),
      setSession: guard(store.channelBindings.setSession.bind(store.channelBindings)),
      setAgent: guard(store.channelBindings.setAgent.bind(store.channelBindings)),
      delete: guard(store.channelBindings.delete.bind(store.channelBindings)),
    },
    channelCodes: {
      create: guard(store.channelCodes.create.bind(store.channelCodes)),
      consume: guard(store.channelCodes.consume.bind(store.channelCodes)),
      deleteForOwner: guard(store.channelCodes.deleteForOwner.bind(store.channelCodes)),
    },
    sandboxServices: {
      list: guard(store.sandboxServices.list.bind(store.sandboxServices)),
      put: guard(store.sandboxServices.put.bind(store.sandboxServices)),
      delete: guard(store.sandboxServices.delete.bind(store.sandboxServices)),
      sandboxes: guard(store.sandboxServices.sandboxes.bind(store.sandboxServices)),
    },
    opsSettings: guardAll(store.opsSettings),
    databaseInfo: guard(store.databaseInfo.bind(store)),
    channelConfigs: {
      list: guard(store.channelConfigs.list.bind(store.channelConfigs)),
      get: guard(store.channelConfigs.get.bind(store.channelConfigs)),
      put: guard(store.channelConfigs.put.bind(store.channelConfigs)),
      delete: guard(store.channelConfigs.delete.bind(store.channelConfigs)),
    },
    externalRuns: {
      put: guard(store.externalRuns.put.bind(store.externalRuns)),
      list: guard(store.externalRuns.list.bind(store.externalRuns)),
      interruptRunning: guard(store.externalRuns.interruptRunning.bind(store.externalRuns)),
    },
    usage: Object.fromEntries(
      (Object.keys(store.usage) as Array<keyof UsageCollection>)
        .map(key => [key, guard((store.usage[key] as (...args: never[]) => Promise<unknown>).bind(store.usage))]),
    ) as unknown as UsageCollection,
    problems: Object.fromEntries(
      (Object.keys(store.problems) as Array<keyof ProblemCollection>)
        .map(key => [key, guard((store.problems[key] as (...args: never[]) => Promise<unknown>).bind(store.problems))]),
    ) as unknown as ProblemCollection,
    modelKinds: {
      all: guard(store.modelKinds.all.bind(store.modelKinds)),
      set: guard(store.modelKinds.set.bind(store.modelKinds)),
      forget: guard(store.modelKinds.forget.bind(store.modelKinds)),
    },
    notifications: {
      get: guard(store.notifications.get.bind(store.notifications)),
      put: guard(store.notifications.put.bind(store.notifications)),
    },
    published: Object.fromEntries(
      (Object.keys(store.published) as Array<keyof PublishedCollection>)
        .map(key => [key, guard((store.published[key] as (...args: never[]) => Promise<unknown>).bind(store.published))]),
    ) as unknown as PublishedCollection,
    replays: Object.fromEntries(
      (Object.keys(store.replays) as Array<keyof ReplayCollection>)
        .map(key => [key, guard((store.replays[key] as (...args: never[]) => Promise<unknown>).bind(store.replays))]),
    ) as unknown as ReplayCollection,
    projects: guardProjects(store.projects),
    sessions: {
      insert: guard(sessions.insert.bind(sessions)),
      update: guard(sessions.update.bind(sessions)),
      mergeMetadata: guard(sessions.mergeMetadata.bind(sessions)),
      get: guard(sessions.get.bind(sessions)),
      delete: guard(sessions.delete.bind(sessions)),
      list: guard(sessions.list.bind(sessions)),
      unused: guard(store.sessions.unused.bind(store.sessions)),
      listResumable: guard(sessions.listResumable.bind(sessions)),
      ownersOf: guard(sessions.ownersOf.bind(sessions)),
    },
    files: guardFiles(store.files),
    skills: guardSkills(store.skills),
    skillVersions: guardSkillVersions(store.skillVersions),
    agentNotes: {
      insert: guard(store.agentNotes.insert.bind(store.agentNotes)),
      get: guard(store.agentNotes.get.bind(store.agentNotes)),
      list: guard(store.agentNotes.list.bind(store.agentNotes)),
      update: guard(store.agentNotes.update.bind(store.agentNotes)),
      delete: guard(store.agentNotes.delete.bind(store.agentNotes)),
      deleteAll: guard(store.agentNotes.deleteAll.bind(store.agentNotes)),
      pendingByAgent: guard(store.agentNotes.pendingByAgent.bind(store.agentNotes)),
    },
    appEdits: {
      put: guard(store.appEdits.put.bind(store.appEdits)),
      get: guard(store.appEdits.get.bind(store.appEdits)),
      list: guard(store.appEdits.list.bind(store.appEdits)),
    },
    learningData: Object.fromEntries(
      (Object.keys(store.learningData) as Array<keyof LearningDataCollection>)
        .map(key => [key, guard((store.learningData[key] as (...args: never[]) => Promise<unknown>).bind(store.learningData))]),
    ) as unknown as LearningDataCollection,
    learningLedger: Object.fromEntries(
      (Object.keys(store.learningLedger) as Array<keyof LearningLedgerCollection>)
        .map(key => [key, guard((store.learningLedger[key] as (...args: never[]) => Promise<unknown>).bind(store.learningLedger))]),
    ) as unknown as LearningLedgerCollection,
    secrets: {
      get: guard(store.secrets.get.bind(store.secrets)),
      put: guard(store.secrets.put.bind(store.secrets)),
      list: guard(store.secrets.list.bind(store.secrets)),
      setMeta: guard(store.secrets.setMeta.bind(store.secrets)),
      delete: guard(store.secrets.delete.bind(store.secrets)),
    },
    audit: guard(store.audit.bind(store)),
    close: () => store.close(),
  }
}

/** Migrating or opening the store failed at plugin start. `/v1` answers 503 `store_unavailable` until the plugin restarts. */
export class StoreStartError extends Error {
  /** @param cause - migration or connection error. */
  constructor(cause: unknown) {
    super(`agents store failed to start: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
    this.name = 'StoreStartError'
  }
}
