/**
 * What a chat keeps on disk outside the store: the working folder Agentry made for it, and DSH's log of it and of its
 * subagents. DSH has no call to delete a stored session (`SessionPersistence` only creates, opens and lists), so the
 * folder its own `list` names is removed here.
 *
 * Two rules keep this from taking anything else: only `<workspaces>/<owner>/<session id>` and a folder named after the
 * session are ever removed, and a working folder that another session works in stays.
 */
import { removeHostShadow } from '../history/host-shadow.ts'
import { lstat, opendir, readdir, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'
import type { OwnerId } from '../auth/authenticator.ts'
import { roomState } from '../coding/room.ts'
import { directorySegment } from '../environment/local.ts'

/** The part of `ctx.sessionPersistence` used here. */
export interface SessionLogs {
  list(): Promise<ReadonlyArray<{
    header: { id: string; cwd?: string; parentSession?: string; origin?: string }
    sizeBytes?: number
    location?: { kind: string; path: string }
  }>>
}

/** One stored DSH session. */
export interface LogEntry {
  id: string
  /** The chat it belongs to: itself, or the top of its parents. */
  root: string
  cwd: string | undefined
  /** Its own folder; undefined when DSH's layout is not the one known here. */
  dir: string | undefined
  bytes: number
}

/** Ids of chats made by the API (`session-create.ts`). */
export const CHAT_ID = /^sess_[a-f0-9]{32}$/u

const within = (base: string, target: string): boolean => target === base || target.startsWith(base + sep)

/** Size of a file or folder in bytes, how many files, and its newest change; symbolic links are counted, not followed. A missing one is 0. */
export async function sizeOf(path: string): Promise<{ bytes: number; files: number; newestMs: number }> {
  let bytes = 0
  let files = 0
  let newestMs = 0
  const pending = [path]
  const work = async (): Promise<void> => {
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      try {
        const info = await lstat(next)
        bytes += info.size
        newestMs = Math.max(newestMs, info.mtimeMs)
        if (!info.isDirectory()) files += 1
        else for await (const entry of await opendir(next)) pending.push(join(next, entry.name))
      } catch (error: unknown) {
        // Gone meanwhile, or not readable by this service: it counts as nothing.
        if (!['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      }
    }
  }
  await work()
  await Promise.all(Array.from({ length: 8 }, work))
  return { bytes, files, newestMs }
}

export class SessionFiles {
  readonly #options: { logs: () => SessionLogs | undefined; workspacesRoot: string; undoDir?: string; /** Holds a folder of skills for each chat with an agent on this computer. */ brainSkills?: string; warn: (message: string) => void }
  #waiting: Array<{ owner: OwnerId; id: string }> = []
  #running: Promise<void> | undefined

  constructor(options: { logs: () => SessionLogs | undefined; workspacesRoot: string; undoDir?: string; brainSkills?: string; warn: (message: string) => void }) {
    this.#options = options
  }

  /** The folder a chat of this owner works in when nobody chose another. */
  folderOf(owner: OwnerId, sessionId: string): string {
    return join(this.#options.workspacesRoot, directorySegment(owner, 'owner'), sessionId)
  }

  /** Every session DSH has stored. */
  async entries(): Promise<LogEntry[]> {
    const found = await this.#options.logs()?.list() ?? []
    const parents = new Map(found.map(({ header }) => [String(header.id), header.parentSession === undefined ? undefined : String(header.parentSession)]))
    const rootOf = (id: string): string => {
      const seen = new Set<string>()
      let at = id
      for (let parent = parents.get(at); parent !== undefined && !seen.has(parent); parent = parents.get(at)) {
        seen.add(at)
        at = parent
      }
      return at
    }
    return found.map(({ header, sizeBytes, location }) => {
      const id = String(header.id)
      const dir = location?.kind === 'jsonl' ? dirname(location.path) : undefined
      return { id, root: rootOf(id), cwd: header.cwd, dir: dir !== undefined && basename(dir) === id ? dir : undefined, bytes: sizeBytes ?? 0 }
    })
  }

  /** Chats with a working folder of the owner's, by folder name. */
  async folders(owner: OwnerId): Promise<string[]> {
    try {
      const entries = await readdir(join(this.#options.workspacesRoot, directorySegment(owner, 'owner')), { withFileTypes: true })
      return entries.filter(entry => entry.isDirectory() && CHAT_ID.test(entry.name)).map(entry => entry.name)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  /** Remove a deleted chat's files in the background; deletes close together share one look at DSH's sessions. */
  forget(owner: OwnerId, sessionId: string): void {
    this.#waiting.push({ owner, id: sessionId })
    this.#running ??= (async () => {
      while (this.#waiting.length > 0) {
        const batch = this.#waiting
        this.#waiting = []
        try {
          const failed = await this.remove(batch)
          if (failed > 0) this.#options.warn(`agents-api: the files of ${String(failed)} deleted chat(s) could not all be removed; Settings, Storage lists them as leftovers`)
        } catch (error: unknown) {
          this.#options.warn(`agents-api: could not remove the files of ${String(batch.length)} deleted chat(s): ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    })().finally(() => { this.#running = undefined })
  }

  /** Resolves when the work of every `forget` so far is done. */
  async settled(): Promise<void> {
    while (this.#running !== undefined) await this.#running
  }

  /**
   * Remove the folders and logs of chats that are gone.
   * @returns how many chats kept something.
   */
  async remove(chats: ReadonlyArray<{ owner: OwnerId; id: string }>): Promise<number> {
    const entries = await this.entries()
    const gone = new Set(chats.map(chat => chat.id))
    let failed = 0
    for (const { owner, id } of chats) {
      if (!CHAT_ID.test(id)) continue
      try {
        const folder = this.folderOf(owner, id)
        const shared = entries.some(entry => !gone.has(entry.root) && entry.cwd !== undefined && within(folder, entry.cwd))
        if (!shared) await rm(folder, { recursive: true, force: true, maxRetries: 3 })
        await rm(roomState(this.#options.workspacesRoot, id), { recursive: true, force: true, maxRetries: 3 })
        if (this.#options.brainSkills !== undefined) await rm(join(this.#options.brainSkills, id), { recursive: true, force: true, maxRetries: 3 })
        if (this.#options.undoDir !== undefined) await removeHostShadow(this.#options.undoDir, id)
        for (const entry of entries) if (entry.root === id) await this.#removeLog(entry, id)
      } catch (error: unknown) {
        failed += 1
        this.#options.warn(`agents-api: could not remove the files of ${id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return failed
  }

  /** Remove DSH's logs of these sessions, and nothing else. */
  async removeLogs(ids: readonly string[]): Promise<void> {
    const gone = new Set(ids)
    for (const entry of await this.entries()) if (gone.has(entry.id)) await this.#removeLog(entry, entry.id)
  }

  async #removeLog(entry: LogEntry, chat: string): Promise<void> {
    if (entry.dir === undefined) return
    await rm(entry.dir, { recursive: true, force: true, maxRetries: 3 })
    const project = dirname(entry.dir)
    // DSH's cached summary of the session holds its title and last words.
    await rm(join(dirname(dirname(project)), 'storages', 'session_projcache', 'sessions', `${entry.id}.json`), { force: true })
    // The project folder of a chat's own working folder is empty now; one shared by several chats stays.
    if (basename(project).includes(chat)) await rmdir(project).catch(() => undefined)
  }
}
