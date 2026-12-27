/** Storage and auto-delete: above all, what must stay. Real folders, the memory store, and a stand-in for DSH's session list. */
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { SessionFiles, type SessionLogs } from '../src/ops/session-files.ts'
import { StorageService } from '../src/ops/storage.ts'
import type { SessionIndexRow } from '../src/store/store.ts'
import { MemoryStore } from './support/memory-store.ts'

const A = ownerId('alice')
const DAY = 86_400_000
const chat = (n: number): string => `sess_${String(n).padStart(32, '0')}`

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ops-storage-'))
  const workspacesRoot = join(root, 'workspaces')
  const sessions = join(root, 'dsh', 'sessions')
  const store = new MemoryStore()
  await store.ensureOwner(A)
  const listed: Array<Awaited<ReturnType<SessionLogs['list']>>[number]> = []
  const warn = vi.fn()
  const files = new SessionFiles({ logs: () => ({ list: async () => listed }), workspacesRoot, warn })
  const past = new Date(Date.now() - 3 * DAY)
  /** DSH's log of a session, last written three days ago. */
  const log = (id: string, cwd: string, parentSession?: string): string => {
    const dir = join(sessions, `--${cwd.replaceAll('/', '-')}--`, id)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'session.v4.jsonl.zstd')
    writeFileSync(path, 'x'.repeat(100))
    for (const at of [path, dir]) utimesSync(at, past, past)
    listed.push({ header: { id, cwd, ...(parentSession === undefined ? {} : { parentSession, origin: 'subagent' }) }, sizeBytes: 100, location: { kind: 'jsonl', path } })
    return dir
  }
  const folder = (id: string): string => {
    const dir = files.folderOf(A, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'a.txt'), 'y'.repeat(1000))
    for (const at of [join(dir, 'a.txt'), dir]) utimesSync(at, past, past)
    return dir
  }
  const row = async (id: string, metadata: Record<string, string> = {}, days = 100, status: SessionIndexRow['status'] = 'idle'): Promise<void> => {
    const at = new Date(Date.now() - days * DAY)
    await store.sessions.insert({ id, ownerId: A, agentId: null, environmentId: null, projectId: null, dshSessionId: id, status, lastError: null, model: 'm', reasoningEffort: null, body: { agent: { model: 'm' }, metadata } as never, createdAt: at, updatedAt: at })
  }
  const scheduled = new Set<string>()
  const busy = new Set<string>()
  const discarded: string[] = []
  const deps = {
    store: () => store, files, keptRoot: join(workspacesRoot, '.kept'), workspacesRoot,
    scheduledSessions: async (): Promise<ReadonlySet<string>> => scheduled, isBusy: (id: string) => busy.has(id),
    discard: async (owner: typeof A, id: string) => { discarded.push(id); await store.sessions.delete(id, owner) },
    info: vi.fn(), warn,
  }
  return { root, workspacesRoot, store, files, log, folder, row, scheduled, busy, discarded, deps, storage: new StorageService(deps), warn }
}

describe('files of a deleted chat', () => {
  it('go with the logs of its subagents; the folder the person chose and other chats stay', async () => {
    const { root, files, log, folder } = await setup()
    const chosen = join(root, 'my-project')
    mkdirSync(chosen)
    const mine = folder(chat(1))
    const [own, child] = [log(chat(1), chosen), log('child-1', mine, chat(1))]
    const [otherFolder, otherLog] = [folder(chat(2)), log(chat(2), chosen)]
    files.forget(A, chat(1))
    await files.settled()
    expect([mine, own, child].map(existsSync)).toEqual([false, false, false])
    expect([chosen, otherFolder, otherLog].map(existsSync)).toEqual([true, true, true])
  })

  it('stay when another chat works in that folder, and a link in it is not followed', async () => {
    const { root, files, log, folder, warn } = await setup()
    const shared = folder(chat(1))
    log(chat(2), join(shared, 'sub'))
    files.forget(A, chat(1))
    const outside = join(root, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'keep.txt'), 'k')
    symlinkSync(outside, join(folder(chat(3)), 'link'))
    files.forget(A, chat(3))
    // Not a chat's id: nothing is touched.
    files.forget(A, '..')
    await files.settled()
    expect(existsSync(shared)).toBe(true)
    expect(existsSync(files.folderOf(A, chat(3)))).toBe(false)
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true)
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('storage', () => {
  it('counts the owner\'s chats, and lists and clears only what belongs to no chat', async () => {
    const { root, storage, log, folder, row } = await setup()
    await row(chat(1), { title: 'One' })
    const [kept, keptLog] = [folder(chat(1)), log(chat(1), folder(chat(1)))]
    const gone = folder(chat(2))
    const goneLog = log(chat(2), gone)
    // Another Agentry's chat with the same DSH home, a chat in a Linux sandbox, and one being made right now.
    const [foreign, sandboxed] = [log(chat(3), join(root, 'elsewhere', chat(3))), log(chat(4), '/workspace')]
    const fresh = folder(chat(5))
    utimesSync(fresh, new Date(), new Date())
    const use = await storage.use(A, true)
    expect(use.measuring).toBe(false)
    expect(use.parts.map(part => [part.id, part.count])).toEqual([['folders', 1], ['history', 1], ['files', 0], ['projects', 0]])
    expect(use.largest_chats).toEqual([expect.objectContaining({ session_id: chat(1), title: 'One' })])
    expect(use.leftovers.count).toBe(1)
    expect(await storage.clearLeftovers(A)).toMatchObject({ removed: 1, failed: 0 })
    expect([gone, goneLog].map(existsSync)).toEqual([false, false])
    expect([kept, keptLog, foreign, sandboxed, fresh].map(existsSync)).toEqual([true, true, true, true, true])
  })
})

describe('auto-delete', () => {
  it('is off until days are chosen', async () => {
    const { storage, row, discarded } = await setup()
    await row(chat(1))
    await storage.sweep()
    expect(discarded).toEqual([])
    expect(await storage.autoDelete(A)).toEqual({ chat_days: null, run_days: null, preview: { chats: 0, runs: 0 }, last_run: null })
  })

  it('deletes only old plain chats', async () => {
    const { storage, row, discarded, scheduled, busy } = await setup()
    await row(chat(1))
    await row(chat(2), {}, 5)
    for (const [n, key] of ['bot_id', 'room_id', 'kanban_card', 'place'].entries()) await row(chat(10 + n), { [key]: 'x' })
    await row(chat(20), { starred: 'true' })
    await row(chat(21), {}, 100, 'requires_action')
    await row(chat(22))
    scheduled.add(chat(22))
    await row(chat(23))
    busy.add(chat(23))
    expect((await storage.autoDelete(A, { chat_days: 30, run_days: null })).preview.chats).toBe(1)
    await storage.setAutoDelete(A, { chat_days: 30 })
    await Promise.all([storage.sweep(), storage.sweep()])
    expect(discarded).toEqual([chat(1)])
    expect((await storage.autoDelete(A)).last_run).toMatchObject({ chats: 1, runs: 0 })
  })

  it('deletes nothing when the schedules cannot be read, and goes on after one chat that fails', async () => {
    const { deps, row, discarded, warn } = await setup()
    await row(chat(1), {}, 200)
    await row(chat(2))
    const blind = new StorageService({ ...deps, scheduledSessions: async () => { throw new Error('no schedules') } })
    await blind.setAutoDelete(A, { chat_days: 30 })
    await blind.sweep()
    expect(discarded).toEqual([])
    expect(warn).toHaveBeenCalled()
    const storage = new StorageService({ ...deps, discard: async (owner, id) => { if (id === chat(1)) throw new Error('busy'); await deps.discard(owner, id) } })
    await storage.sweep()
    expect(discarded).toEqual([chat(2)])
  })

  it('refuses days that are not a whole number from 1 to 3650', async () => {
    const { storage } = await setup()
    for (const days of [0, -1, 1.5, 3651, 'x', true]) await expect(storage.setAutoDelete(A, { chat_days: days })).rejects.toMatchObject({ status: 400 })
  })
})
