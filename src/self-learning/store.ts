/**
 * Hermes-shaped filesystem store for the self-learning plugin.
 *
 * Every record lives under `<root>/<principal-kind>/<sha256(principal.id)>/`. No
 * global rows, no raw principal id in a path, and no dependency on `@agentry/api`.
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import type { LearningPrincipal, MemoryProposal, MemorySnapshot, SkillProposal, SkillSinkResult } from './contract.ts'

export type ProposalStatus = 'pending' | 'approved' | 'rejected' | 'applied' | 'quarantined' | 'archived'

/** Cadence and hourly review budget; `bumpCounters` persists it across restarts. */
export interface LearningCounters {
  userTurns: number
  toolIterations: number
  lastReviewAt: string | null
  reviewCalls: number
  reviewWindowStart: string | null
}

/** Per-session cadence kept beside the principal-wide hourly budget (Hermes counts per session). */
interface SessionCadence {
  userTurns: number
  toolIterations: number
  lastReviewAt: string | null
  updatedAt: string
}

/** Sessions remembered per principal; the least recently updated are dropped. */
const MAX_TRACKED_SESSIONS = 200

/** Additive fields plus timestamps the turn hook marks when it reviews. */
export interface CounterUpdate {
  userTurns?: number
  toolIterations?: number
  lastReviewAt?: string | null
  reviewCalls?: number
  reviewWindowStart?: string | null
}

/** One row in `proposals/<id>.json`; `principal` is data, never a path segment. */
export interface StoredProposal {
  id: string
  principal: LearningPrincipal
  status: ProposalStatus
  proposal: SkillProposal | MemoryProposal
  createdAt: string
  updatedAt: string
  location?: string
}

export interface SkillUsageEntry {
  name: string
  at: string
  proposalId?: string
  success?: boolean
}

export interface AuditEntry {
  action: string
  at: string
  actor?: string
  proposalId?: string
  detail?: unknown
}

export interface ProposalOptions {
  id?: string
  status?: ProposalStatus
  location?: string
}

export interface LearningStore {
  /** Absolute store root, so the sink can place quarantine files beside drafts. */
  readonly root: string
  /**
   * With a `sessionId`, `userTurns`, `toolIterations` and `lastReviewAt` are that session's;
   * `reviewCalls` and `reviewWindowStart` stay principal-wide (the hourly cap).
   */
  getCounters(principal: LearningPrincipal, sessionId?: string): Promise<LearningCounters>
  bumpCounters(principal: LearningPrincipal, update: CounterUpdate, sessionId?: string): Promise<LearningCounters>
  insertProposal(principal: LearningPrincipal, proposal: StoredProposal['proposal'], options?: ProposalOptions): Promise<StoredProposal>
  getProposal(id: string, principal: LearningPrincipal): Promise<StoredProposal | undefined>
  listProposals(principal: LearningPrincipal, status?: ProposalStatus): Promise<StoredProposal[]>
  updateProposalStatus(id: string, principal: LearningPrincipal, status: ProposalStatus): Promise<StoredProposal | undefined>
  getMemory(principal: LearningPrincipal): Promise<MemorySnapshot>
  putMemory(principal: LearningPrincipal, memory: Pick<MemorySnapshot, 'user' | 'agent'>): Promise<void>
  recordUsage(principal: LearningPrincipal, entry: SkillUsageEntry): Promise<void>
  appendAudit(principal: LearningPrincipal, entry: AuditEntry): Promise<void>
  writePendingSkill(principal: LearningPrincipal, proposal: SkillProposal, id?: string): Promise<SkillSinkResult>
  /** One review attempt and the tokens it used; the per-owner limits read these back. */
  recordReview(principal: LearningPrincipal, entry: ReviewLogEntry): Promise<void>
  /** Reviews today (UTC) and this month's reviews and tokens for the owner, all agents together. */
  reviewUsage(principal: LearningPrincipal, now: Date): Promise<ReviewUsage>
}

export interface ReviewLogEntry {
  at: string
  inputTokens: number
  outputTokens: number
  outcome: 'decision' | 'failed'
}

export interface ReviewUsage {
  reviewsToday: number
  reviewsThisMonth: number
  tokensThisMonth: number
}

/** Start of the UTC day and month of `now`, as ISO strings (string compare orders them). */
export function usagePeriods(now: Date): { dayStart: string; monthStart: string } {
  const y = now.getUTCFullYear()
  const m = now.getUTCMonth()
  return { dayStart: new Date(Date.UTC(y, m, now.getUTCDate())).toISOString(), monthStart: new Date(Date.UTC(y, m, 1)).toISOString() }
}

const PRINCIPAL_KINDS = new Set<LearningPrincipal['kind']>(['owner', 'profile'])
const RESERVED_IDS = new Set(['null', 'undefined', 'global'])
const RECORD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/u
const COUNTER_NUMBER_FIELDS = ['userTurns', 'toolIterations', 'reviewCalls'] as const
const COUNTER_TIMESTAMP_FIELDS = ['lastReviewAt', 'reviewWindowStart'] as const

/** Validate before any path is built; hashes the id so no raw id reaches the filesystem. */
function encodedPrincipal(principal: LearningPrincipal): { kind: LearningPrincipal['kind']; encoded: string } {
  if (principal === null || typeof principal !== 'object') throw new Error('self-learning: invalid principal')
  const { kind, id } = principal
  if (!PRINCIPAL_KINDS.has(kind)) throw new Error('self-learning: invalid principal kind')
  if (typeof id !== 'string' || id === '' || id.trim() !== id) throw new Error('self-learning: invalid principal id')
  if (RESERVED_IDS.has(id.toLowerCase())) throw new Error('self-learning: invalid principal id')
  if (isAbsolute(id) || id.includes('/') || id.includes('\\') || id.includes('..') || id.startsWith('.')) {
    throw new Error('self-learning: invalid principal id')
  }
  if (/[\u0000-\u001f\u007f]/u.test(id)) throw new Error('self-learning: invalid principal id')
  return { kind, encoded: createHash('sha256').update(id, 'utf8').digest('hex') }
}

/** Absolute path of one principal's root. Pure: it never creates directories. */
export function principalRoot(root: string, principal: LearningPrincipal): string {
  const { kind, encoded } = encodedPrincipal(principal)
  return join(resolve(root), kind, encoded)
}

function requireRecordId(id: string): void {
  if (typeof id !== 'string' || !RECORD_ID.test(id) || id.includes('..')) {
    throw new Error(`self-learning: invalid proposal id "${String(id)}"`)
  }
}

function requireSkillName(name: string): void {
  if (typeof name !== 'string' || name.length > 64 || !SKILL_NAME.test(name)) {
    throw new Error(`self-learning: invalid skill name "${String(name)}"`)
  }
}

function blankCounters(): LearningCounters {
  return { userTurns: 0, toolIterations: 0, lastReviewAt: null, reviewCalls: 0, reviewWindowStart: null }
}

function normalizeCounters(value: unknown): LearningCounters {
  const raw = value !== null && typeof value === 'object' ? value as Partial<LearningCounters> : {}
  const finite = (candidate: unknown): number | undefined =>
    typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : undefined
  return {
    userTurns: finite(raw.userTurns) ?? 0,
    toolIterations: finite(raw.toolIterations) ?? 0,
    lastReviewAt: typeof raw.lastReviewAt === 'string' ? raw.lastReviewAt : null,
    reviewCalls: finite(raw.reviewCalls) ?? 0,
    reviewWindowStart: typeof raw.reviewWindowStart === 'string' ? raw.reviewWindowStart : null,
  }
}

export type CounterFile = LearningCounters & { sessions: Record<string, SessionCadence> }

export function normalizeCounterFile(value: unknown): CounterFile {
  const raw = value !== null && typeof value === 'object' ? value as { sessions?: unknown } : {}
  const sessions: Record<string, SessionCadence> = {}
  if (raw.sessions !== null && typeof raw.sessions === 'object') {
    for (const [key, entry] of Object.entries(raw.sessions as Record<string, unknown>)) {
      if (entry === null || typeof entry !== 'object') continue
      const e = entry as Partial<SessionCadence>
      sessions[key] = {
        userTurns: typeof e.userTurns === 'number' && Number.isFinite(e.userTurns) ? e.userTurns : 0,
        toolIterations: typeof e.toolIterations === 'number' && Number.isFinite(e.toolIterations) ? e.toolIterations : 0,
        lastReviewAt: typeof e.lastReviewAt === 'string' ? e.lastReviewAt : null,
        updatedAt: typeof e.updatedAt === 'string' ? e.updatedAt : '',
      }
    }
  }
  return { ...normalizeCounters(value), sessions }
}


/** Reject a counter update that is not finite numbers and strings. */
export function validateCounterUpdate(update: CounterUpdate): void {
  for (const field of COUNTER_NUMBER_FIELDS) {
    const value = update[field]
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
      throw new Error(`self-learning: counters.${field} must be a finite number`)
    }
  }
  for (const field of COUNTER_TIMESTAMP_FIELDS) {
    const value = update[field]
    if (value !== undefined && value !== null && typeof value !== 'string') {
      throw new Error(`self-learning: counters.${field} must be a string or null`)
    }
  }
}

/** Add an update to a counter document; session fields land in that session's entry. Shared by every store. */
export function applyCounterUpdate(next: CounterFile, update: CounterUpdate, sessionId?: string): CounterFile {
  const scoped = sessionId !== undefined && sessionId !== ''
  const sessionOnly = new Set<string>(['userTurns', 'toolIterations', 'lastReviewAt'])
  const entry: SessionCadence = scoped
    ? { ...(Object.prototype.hasOwnProperty.call(next.sessions, sessionId) ? next.sessions[sessionId] as SessionCadence : { userTurns: 0, toolIterations: 0, lastReviewAt: null, updatedAt: '' }) }
    : { userTurns: 0, toolIterations: 0, lastReviewAt: null, updatedAt: '' }
  for (const field of COUNTER_NUMBER_FIELDS) {
    const value = update[field]
    if (value === undefined) continue
    if (scoped && sessionOnly.has(field)) entry[field as 'userTurns' | 'toolIterations'] += value
    else next[field] += value
  }
  for (const field of COUNTER_TIMESTAMP_FIELDS) {
    const value = update[field]
    if (value === undefined) continue
    if (scoped && sessionOnly.has(field)) entry.lastReviewAt = value
    else next[field] = value
  }
  if (scoped) {
    entry.updatedAt = new Date().toISOString()
    next.sessions[sessionId] = entry
    const keys = Object.keys(next.sessions)
    if (keys.length > MAX_TRACKED_SESSIONS) {
      keys.sort((a, b) => (next.sessions[a]?.updatedAt ?? '').localeCompare(next.sessions[b]?.updatedAt ?? ''))
      for (const key of keys.slice(0, keys.length - MAX_TRACKED_SESSIONS)) delete next.sessions[key]
    }
  }
  return next
}

/** The caller's view: session fields replace the principal-wide ones when a session is named. */
export function viewCounters(file: CounterFile, sessionId: string | undefined): LearningCounters {
  const { sessions, ...top } = file
  if (sessionId === undefined || sessionId === '') return top
  const own = Object.prototype.hasOwnProperty.call(sessions, sessionId) ? sessions[sessionId] : undefined
  return {
    ...top,
    userTurns: own?.userTurns ?? 0,
    toolIterations: own?.toolIterations ?? 0,
    lastReviewAt: own?.lastReviewAt ?? null,
  }
}

async function createIfMissing(file: string, content: string): Promise<void> {
  try {
    await writeFile(file, content, { flag: 'wx' })
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

/** All text reads report the same named prefix and full path on failure. */
async function readText(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8')
  } catch (error: unknown) {
    throw new Error(`self-learning: cannot read ${file}: ${(error as Error).message}`, { cause: error })
  }
}

async function readJson<T>(file: string): Promise<T> {
  const text = await readText(file)
  try {
    return JSON.parse(text) as T
  } catch (error: unknown) {
    throw new Error(`self-learning: invalid JSON in ${file}: ${(error as Error).message}`, { cause: error })
  }
}

/** Write to a fresh temporary file in the same directory, then rename over the target. */
async function writeAtomic(file: string, content: string): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, content)
  try {
    await rename(temporary, file)
  } catch (error: unknown) {
    await rm(temporary, { force: true })
    throw error
  }
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then(() => true, () => false)
}

/** Serialize read/modify/write cycles on one file inside this process. */
function lockMap(): <T>(key: string, work: () => Promise<T>) => Promise<T> {
  const locks = new Map<string, Promise<void>>()
  return async <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const previous = locks.get(key) ?? Promise.resolve()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const chain = previous.then(() => gate)
    locks.set(key, chain)
    await previous
    try {
      return await work()
    } finally {
      release()
      if (locks.get(key) === chain) locks.delete(key)
    }
  }
}

export function openLearningStore(root: string): LearningStore {
  const base = resolve(root)
  mkdirSync(base, { recursive: true })
  const withLock = lockMap()

  async function ensurePrincipal(principal: LearningPrincipal): Promise<string> {
    const dir = principalRoot(base, principal)
    await mkdir(join(dir, 'proposals'), { recursive: true })
    await mkdir(join(dir, 'skills'), { recursive: true })
    await Promise.all([
      createIfMissing(join(dir, 'USER.md'), ''),
      createIfMissing(join(dir, 'MEMORY.md'), ''),
      createIfMissing(join(dir, 'counters.json'), `${JSON.stringify(blankCounters())}\n`),
      createIfMissing(join(dir, 'usage.json'), '[]\n'),
      createIfMissing(join(dir, 'audit.jsonl'), ''),
      createIfMissing(join(dir, 'reviews.jsonl'), ''),
    ])
    return dir
  }

  const proposalFile = (dir: string, id: string): string => join(dir, 'proposals', `${id}.json`)

  async function getCounters(principal: LearningPrincipal, sessionId?: string): Promise<LearningCounters> {
    const dir = await ensurePrincipal(principal)
    return viewCounters(normalizeCounterFile(await readJson<unknown>(join(dir, 'counters.json'))), sessionId)
  }

  async function bumpCounters(principal: LearningPrincipal, update: CounterUpdate, sessionId?: string): Promise<LearningCounters> {
    validateCounterUpdate(update)
    const dir = await ensurePrincipal(principal)
    const file = join(dir, 'counters.json')
    return withLock(file, async () => {
      const next = applyCounterUpdate(normalizeCounterFile(await readJson<unknown>(file)), update, sessionId)
      await writeAtomic(file, `${JSON.stringify(next)}\n`)
      return viewCounters(next, sessionId)
    })
  }

  async function insertProposal(
    principal: LearningPrincipal,
    proposal: StoredProposal['proposal'],
    options: ProposalOptions = {},
  ): Promise<StoredProposal> {
    const id = options.id ?? randomUUID()
    requireRecordId(id)
    const dir = await ensurePrincipal(principal)
    const at = new Date().toISOString()
    const row: StoredProposal = {
      id,
      principal: { kind: principal.kind, id: principal.id },
      status: options.status ?? 'pending',
      proposal,
      createdAt: at,
      updatedAt: at,
      ...(options.location === undefined ? {} : { location: options.location }),
    }
    await writeAtomic(proposalFile(dir, id), `${JSON.stringify(row)}\n`)
    return row
  }

  async function getProposal(id: string, principal: LearningPrincipal): Promise<StoredProposal | undefined> {
    requireRecordId(id)
    const dir = await ensurePrincipal(principal)
    const file = proposalFile(dir, id)
    if (!await exists(file)) return undefined
    return readJson<StoredProposal>(file)
  }

  async function listProposals(principal: LearningPrincipal, status?: ProposalStatus): Promise<StoredProposal[]> {
    const dir = await ensurePrincipal(principal)
    const files = (await readdir(join(dir, 'proposals'))).filter(name => name.endsWith('.json')).sort()
    const rows = await Promise.all(files.map(name => readJson<StoredProposal>(join(dir, 'proposals', name))))
    return rows
      .filter(row => status === undefined || row.status === status)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  }

  async function updateProposalStatus(
    id: string,
    principal: LearningPrincipal,
    status: ProposalStatus,
  ): Promise<StoredProposal | undefined> {
    requireRecordId(id)
    const dir = await ensurePrincipal(principal)
    const file = proposalFile(dir, id)
    return withLock(file, async () => {
      if (!await exists(file)) return undefined
      const row = await readJson<StoredProposal>(file)
      row.status = status
      row.updatedAt = new Date().toISOString()
      await writeAtomic(file, `${JSON.stringify(row)}\n`)
      return row
    })
  }

  async function getMemory(principal: LearningPrincipal): Promise<MemorySnapshot> {
    const dir = await ensurePrincipal(principal)
    const [user, agent] = await Promise.all([
      readText(join(dir, 'USER.md')),
      readText(join(dir, 'MEMORY.md')),
    ])
    // The version field is reserved for Phase 2; these files are plain text.
    return { version: 0, user, agent }
  }

  async function putMemory(principal: LearningPrincipal, memory: Pick<MemorySnapshot, 'user' | 'agent'>): Promise<void> {
    const dir = await ensurePrincipal(principal)
    await Promise.all([
      writeAtomic(join(dir, 'USER.md'), memory.user),
      writeAtomic(join(dir, 'MEMORY.md'), memory.agent),
    ])
  }

  async function recordUsage(principal: LearningPrincipal, entry: SkillUsageEntry): Promise<void> {
    const dir = await ensurePrincipal(principal)
    const file = join(dir, 'usage.json')
    await withLock(file, async () => {
      const parsed = await readJson<unknown>(file)
      const events = Array.isArray(parsed) ? parsed : []
      events.push(entry)
      await writeAtomic(file, `${JSON.stringify(events)}\n`)
    })
  }

  async function appendAudit(principal: LearningPrincipal, entry: AuditEntry): Promise<void> {
    const dir = await ensurePrincipal(principal)
    const file = join(dir, 'audit.jsonl')
    await withLock(file, async () => {
      const previous = await readText(file)
      const line = `${JSON.stringify(entry)}\n`
      await writeAtomic(file, previous === '' || previous.endsWith('\n') ? previous + line : `${previous}\n${line}`)
    })
  }

  async function writePendingSkill(
    principal: LearningPrincipal,
    proposal: SkillProposal,
    id: string = randomUUID(),
  ): Promise<SkillSinkResult> {
    requireSkillName(proposal.name)
    requireRecordId(id)
    const dir = await ensurePrincipal(principal)
    const skillDir = join(dir, 'skills', proposal.name)
    await mkdir(skillDir, { recursive: true })
    const location = join(skillDir, 'SKILL.md')
    const frontmatter = `---\nname: ${proposal.name}\ndescription: ${proposal.description}\n---\n\n${proposal.body}\n`
    await writeAtomic(location, frontmatter)
    return { id, location }
  }

  async function recordReview(principal: LearningPrincipal, entry: ReviewLogEntry): Promise<void> {
    const dir = await ensurePrincipal(principal)
    const file = join(dir, 'reviews.jsonl')
    await withLock(file, async () => {
      const previous = await readText(file)
      const line = `${JSON.stringify(entry)}\n`
      await writeAtomic(file, previous === '' || previous.endsWith('\n') ? previous + line : `${previous}\n${line}`)
    })
  }

  async function reviewUsage(principal: LearningPrincipal, now: Date): Promise<ReviewUsage> {
    const dir = await ensurePrincipal(principal)
    const { dayStart, monthStart } = usagePeriods(now)
    const usage: ReviewUsage = { reviewsToday: 0, reviewsThisMonth: 0, tokensThisMonth: 0 }
    for (const line of (await readText(join(dir, 'reviews.jsonl'))).split('\n')) {
      if (line.trim() === '') continue
      let row: Partial<ReviewLogEntry>
      try { row = JSON.parse(line) as Partial<ReviewLogEntry> } catch { continue }
      if (typeof row.at !== 'string' || row.at < monthStart) continue
      usage.reviewsThisMonth += 1
      usage.tokensThisMonth += (Number(row.inputTokens) || 0) + (Number(row.outputTokens) || 0)
      if (row.at >= dayStart) usage.reviewsToday += 1
    }
    return usage
  }

  return {
    root: base,
    recordReview,
    reviewUsage,
    getCounters,
    bumpCounters,
    insertProposal,
    getProposal,
    listProposals,
    updateProposalStatus,
    getMemory,
    putMemory,
    recordUsage,
    appendAudit,
    writePendingSkill,
  }
}
