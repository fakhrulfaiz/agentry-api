/** Storage: what the owner's chats use, leftovers of deleted chats, and deleting old chats and workflow runs by itself. */
import { hostRepository } from '../history/host-shadow.ts'
import { statfs } from 'node:fs/promises'
import { join } from 'node:path'
import type { OwnerId } from '../auth/authenticator.ts'
import { directorySegment } from '../environment/local.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { everything } from '../move/out.ts'
import type { ProjectListQuery } from '../types.ts'
import type { Store } from '../store/store.ts'
import { sizeOf, type SessionFiles } from './session-files.ts'

const DAY_MS = 86_400_000
/** A folder this young may belong to a chat that is being made: its row comes after its folder. */
const FRESH_MS = DAY_MS
/** Measured again after this long. */
const KEEP_MS = 600_000
/** Chats deleted per owner in one sweep; the next one goes on. */
const AT_ONCE = 200

export interface StoragePart { id: 'folders' | 'history' | 'files' | 'projects'; bytes: number; count: number }

export interface StorageUse {
  measured_at: number | null
  parts: StoragePart[]
  largest_chats: Array<{ session_id: string; title: string; bytes: number }>
  leftovers: { bytes: number; count: number; newest_at: number | null }
}

/** Days after which the owner's unused chats and finished workflow runs go; null keeps them. */
export interface AutoDelete { chat_days: number | null; run_days: number | null }
export interface AutoDeleteRun { at: number; chats: number; runs: number }

export interface StorageDeps {
  store: () => Store
  files: SessionFiles
  /** Folder with the kept copies of handed-over files; undefined when they are in S3. */
  keptRoot: string | undefined
  workspacesRoot: string
  /** The copies behind Undo, counted with the chats' folders. */
  undoDir?: string
  /** Chats a scheduled task delivers to or involves. */
  scheduledSessions: () => Promise<ReadonlySet<string>>
  /** Whether the chat works or waits right now, whatever its row says. */
  isBusy: (sessionId: string) => boolean
  /** Delete a chat with everything of it (`SessionRoutes.discardSession`). */
  discard: (owner: OwnerId, sessionId: string) => Promise<void>
  info: (message: string) => void
  warn: (message: string) => void
  now?: () => number
}

const EMPTY: StorageUse = { measured_at: null, parts: [], largest_chats: [], leftovers: { bytes: 0, count: 0, newest_at: null } }

/** Whether the auto-delete leaves this chat alone, by its metadata. */
export function isKept(metadata: Record<string, string>): boolean {
  return metadata['starred'] === 'true' || ['bot_id', 'room_id', 'kanban_card', 'place'].some(key => metadata[key] !== undefined)
}

/** @returns whole days from 1 to 3650, or null. @throws AgentsApiRequestError 400 otherwise. */
export function daysOf(value: unknown, field: string): number | null {
  if (value === null || value === undefined || value === '') return null
  const days = typeof value === 'string' ? Number(value) : value
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 3650) throw new AgentsApiRequestError(`"${field}" must be a whole number of days from 1 to 3650, or null`, 400, 'invalid_value')
  return days
}

const keyOf = (owner: string): string => `auto-delete:${owner}`

export class StorageService {
  readonly #deps: StorageDeps
  readonly #measured = new Map<OwnerId, StorageUse>()
  readonly #measuring = new Map<OwnerId, Promise<StorageUse>>()
  #sweeping: Promise<void> | undefined

  constructor(deps: StorageDeps) {
    this.#deps = deps
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now()
  }

  // ----- what is used -----

  /** The last measurement, or a new one when it is old or `fresh`; waits at most `waitMs` for it. */
  async use(owner: OwnerId, fresh: boolean, waitMs = 3000): Promise<StorageUse & { measuring: boolean }> {
    const last = this.#measured.get(owner)
    if (last !== undefined && !fresh && !this.#measuring.has(owner) && this.#now() - (last.measured_at ?? 0) * 1000 < KEEP_MS) return { ...last, measuring: false }
    let running = this.#measuring.get(owner)
    if (running === undefined) {
      running = this.#measure(owner)
        .then((use) => { this.#measured.set(owner, use); return use })
        .finally(() => { this.#measuring.delete(owner) })
      this.#measuring.set(owner, running)
    }
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<undefined>((resolve) => { timer = setTimeout(() => { resolve(undefined) }, waitMs) })
    // A failure after the wait is over is told to the next one who asks.
    running.catch(() => undefined)
    const done = await Promise.race([running, late]).finally(() => { clearTimeout(timer) })
    return done === undefined ? { ...(last ?? EMPTY), measuring: true } : { ...done, measuring: false }
  }

  async #measure(owner: OwnerId): Promise<StorageUse> {
    const { files, keptRoot } = this.#deps
    const [folders, logs] = [await files.folders(owner), await files.entries()]
    const owners = await this.#owners([...folders, ...logs.map(entry => entry.root)])
    const perChat = new Map<string, number>()
    const add = (id: string, bytes: number): void => { perChat.set(id, (perChat.get(id) ?? 0) + bytes) }
    const total = { folders: { bytes: 0, count: 0 }, history: { bytes: 0, count: 0 }, files: { bytes: 0, count: 0 }, projects: { bytes: 0, count: 0 } }
    for (const project of await everything(q => this.#deps.store().projects.list({ owner, status: 'all', ...q } as ProjectListQuery))) {
      const { bytes, files: count } = await sizeOf(join(this.#deps.workspacesRoot, directorySegment(owner, 'owner'), project.id))
      total.projects.bytes += bytes
      total.projects.count += count
    }
    for (const id of folders) {
      if (owners.get(id) !== owner) continue
      const { bytes } = await sizeOf(files.folderOf(owner, id))
      total.folders.bytes += bytes
      total.folders.count += 1
      add(id, bytes)
      if (this.#deps.undoDir === undefined) continue
      const copies = (await sizeOf(hostRepository(this.#deps.undoDir, id))).bytes
      total.folders.bytes += copies
      add(id, copies)
    }
    for (const entry of logs) {
      if (owners.get(entry.root) !== owner) continue
      total.history.bytes += entry.bytes
      if (entry.root === entry.id) total.history.count += 1
      add(entry.root, entry.bytes)
    }
    if (keptRoot !== undefined) {
      for (const [id, of] of owners) {
        if (of !== owner) continue
        const { bytes, files: count } = await sizeOf(join(keptRoot, 'sessions', id))
        if (count === 0) continue
        total.files.bytes += bytes
        total.files.count += count
        add(id, bytes)
      }
    }
    const largest = [...perChat].sort((a, b) => b[1] - a[1]).slice(0, 10)
    const left = await this.#leftovers(owner, folders, logs, owners)
    return {
      measured_at: Math.floor(this.#now() / 1000),
      parts: (['folders', 'history', 'files', 'projects'] as const).map(id => ({ id, ...total[id] })),
      largest_chats: await Promise.all(largest.map(async ([id, bytes]) => ({
        session_id: id, title: (await this.#deps.store().sessions.get(id, owner))?.body?.metadata?.['title'] ?? '', bytes,
      }))),
      leftovers: { bytes: left.reduce((sum, item) => sum + item.bytes, 0), count: left.length, newest_at: left.length === 0 ? null : Math.floor(Math.max(...left.map(item => item.newestMs)) / 1000) },
    }
  }

  async #owners(ids: readonly string[]): Promise<Map<string, OwnerId>> {
    const all = [...new Set(ids)]
    const found = new Map<string, OwnerId>()
    for (let at = 0; at < all.length; at += 1000) for (const [id, owner] of await this.#deps.store().sessions.ownersOf(all.slice(at, at + 1000))) found.set(id, owner)
    return found
  }

  /**
   * Files of chats the store no longer knows: in the owner's folder, or logged as working below it. A log of a chat in a
   * Linux sandbox names no owner, so it is not listed; the DSH home may also hold another Agentry's chats.
   */
  async #leftovers(owner: OwnerId, folders: readonly string[], logs: Awaited<ReturnType<SessionFiles['entries']>>, owners: ReadonlyMap<string, OwnerId>): Promise<Array<{ id: string; bytes: number; newestMs: number }>> {
    const { files } = this.#deps
    const base = files.folderOf(owner, 'x').slice(0, -1)
    const ids = new Set(folders.filter(id => !owners.has(id)))
    for (const entry of logs) if (entry.root === entry.id && !owners.has(entry.id) && /^sess_[a-f0-9]{32}$/u.test(entry.id) && entry.dir !== undefined && entry.cwd?.startsWith(base) === true) ids.add(entry.id)
    const found: Array<{ id: string; bytes: number; newestMs: number }> = []
    for (const id of ids) {
      const sizes = await Promise.all([files.folderOf(owner, id), ...logs.flatMap(entry => entry.root === id && entry.dir !== undefined ? [entry.dir] : [])].map(sizeOf))
      const item = { id, bytes: sizes.reduce((sum, size) => sum + size.bytes, 0), newestMs: Math.max(...sizes.map(size => size.newestMs)) }
      if (this.#now() - item.newestMs > FRESH_MS) found.push(item)
    }
    return found
  }

  /** Remove the leftovers of the owner's deleted chats. */
  async clearLeftovers(owner: OwnerId): Promise<{ removed: number; freed_bytes: number; failed: number }> {
    const { files } = this.#deps
    const [folders, logs] = [await files.folders(owner), await files.entries()]
    // Looked up now, not from the last measurement: a chat restored since then is no leftover.
    const left = await this.#leftovers(owner, folders, logs, await this.#owners([...folders, ...logs.map(entry => entry.root)]))
    const failed = await files.remove(left.map(({ id }) => ({ owner, id })))
    this.#measured.delete(owner)
    this.#deps.info(`agents-api: storage: removed the files of ${String(left.length - failed)} deleted chat(s)`)
    return { removed: left.length - failed, freed_bytes: left.reduce((sum, item) => sum + item.bytes, 0), failed }
  }

  /** Free and total space of the disk with the work folders. */
  async disk(): Promise<{ free: number; total: number } | undefined> {
    try {
      const info = await statfs(this.#deps.workspacesRoot)
      return { free: info.bavail * info.bsize, total: info.blocks * info.bsize }
    } catch {
      return undefined
    }
  }

  // ----- auto-delete -----

  async #saved(owner: OwnerId): Promise<AutoDelete & { last_run: AutoDeleteRun | null }> {
    const body = (await this.#deps.store().opsSettings.get(keyOf(owner)))?.body as Partial<AutoDelete & { last_run: AutoDeleteRun | null }> | undefined
    return { chat_days: body?.chat_days ?? null, run_days: body?.run_days ?? null, last_run: body?.last_run ?? null }
  }

  /** The saved days, and what `days` (or the saved ones) would delete now. */
  async autoDelete(owner: OwnerId, days?: AutoDelete): Promise<AutoDelete & { preview: { chats: number; runs: number }; last_run: AutoDeleteRun | null }> {
    const saved = await this.#saved(owner)
    const of = days ?? saved
    const [chats, runs] = await Promise.all([
      of.chat_days === null ? 0 : this.#unused(owner, of.chat_days).then(ids => ids.length),
      of.run_days === null ? 0 : this.#deps.store().workflowRuns.countFinished(owner, this.#before(of.run_days)),
    ])
    return { chat_days: saved.chat_days, run_days: saved.run_days, preview: { chats, runs }, last_run: saved.last_run }
  }

  async setAutoDelete(owner: OwnerId, body: Record<string, unknown>): Promise<void> {
    const saved = await this.#saved(owner)
    const next = {
      ...saved,
      ...('chat_days' in body ? { chat_days: daysOf(body['chat_days'], 'chat_days') } : {}),
      ...('run_days' in body ? { run_days: daysOf(body['run_days'], 'run_days') } : {}),
    }
    await this.#deps.store().opsSettings.put(keyOf(owner), { body: next, sealed: null })
  }

  #before(days: number): Date {
    return new Date(this.#now() - days * DAY_MS)
  }

  async #unused(owner: OwnerId, days: number): Promise<string[]> {
    const rows = await this.#deps.store().sessions.unused(owner, this.#before(days))
    const left = rows.filter(row => !isKept(row.metadata) && !this.#deps.isBusy(row.id))
    if (left.length === 0) return []
    // When the schedules cannot be read this throws, and nothing is deleted.
    const scheduled = await this.#deps.scheduledSessions()
    return left.filter(row => !scheduled.has(row.id)).map(row => row.id)
  }

  /** Delete what every owner's setting says. Sweeps never overlap and never throw. */
  sweep(): Promise<void> {
    this.#sweeping ??= (async () => {
      const settings = await this.#deps.store().opsSettings.list(keyOf(''))
      for (const { key } of settings) await this.#sweepOwner(key.slice(keyOf('').length) as OwnerId)
    })()
      .catch((error: unknown) => { this.#deps.warn(`agents-api: auto-delete stopped: ${error instanceof Error ? error.message : String(error)}`) })
      .finally(() => { this.#sweeping = undefined })
    return this.#sweeping
  }

  async #sweepOwner(owner: OwnerId): Promise<void> {
    const store = this.#deps.store()
    const { chat_days: chatDays, run_days: runDays } = await this.#saved(owner)
    if (chatDays === null && runDays === null) return
    let chats = 0
    if (chatDays !== null) {
      for (const id of (await this.#unused(owner, chatDays)).slice(0, AT_ONCE)) {
        // Looked at again: the person may have written in it, starred it or turned auto-delete off since.
        const row = await store.sessions.get(id, owner)
        if ((await this.#saved(owner)).chat_days !== chatDays) break
        if (row === undefined || row.updatedAt >= this.#before(chatDays) || row.body === null || isKept(row.body.metadata ?? {}) || this.#deps.isBusy(id)) continue
        try {
          await this.#deps.discard(owner, id)
          chats += 1
        } catch (error: unknown) {
          this.#deps.warn(`agents-api: auto-delete could not remove ${id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    const runs = runDays === null ? 0 : await store.workflowRuns.deleteFinished(owner, this.#before(runDays))
    if (chats + runs > 0) {
      this.#measured.delete(owner)
      this.#deps.info(`agents-api: auto-delete removed ${String(chats)} chat(s) and ${String(runs)} workflow run(s) of one person`)
      // Read again, so days chosen during the sweep are not undone.
      await store.opsSettings.put(keyOf(owner), { body: { ...await this.#saved(owner), last_run: { at: Math.floor(this.#now() / 1000), chats, runs } }, sealed: null })
    }
  }
}
