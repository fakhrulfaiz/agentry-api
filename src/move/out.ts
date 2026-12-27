/**
 * The computer's side of moving bots to a server: pause everything that works on its own, read it all out, and go on again
 * when the move ends without the switch or is undone. Nothing is deleted here.
 *
 * What was paused is written down before it is paused. An API that starts with a move still in the middle starts it all again.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { lstat, open, readdir, readFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import type { ScheduleCatalogEntry, ScheduleService } from '@deepseek-ai/dsh-schedule'
import { AGENTRY_BOT_ID } from '../agent-kind.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import { directorySegment } from '../environment/local.ts'
import { AgentsApiRequestError } from '../errors.ts'
import type { AttachmentsPort } from '../files/attached.ts'
import type { ListQuery } from '../http.ts'
import { candidateSessionIds, ownerOf, toWireTiming } from '../schedules.ts'
import { skillDir } from '../skills/disk.ts'
import type { SessionIndexRow, Store } from '../store/store.ts'
import type { BotPresence, OAIListResponse, OAIProject } from '../types.ts'
import { MOVE_FORMAT, type Line, type LogStore, type Manifest, type MovedFile } from './records.ts'

const PIECE = 256 * 1024
const EVENTS = 100
/** Made again by the tools that made them. */
const SKIPPED = new Set(['node_modules', '.venv', '__pycache__'])

/** How soon a start that found no schedules looks again. */
const AGAIN_MS = 500

interface OutState { id: string; to: string; phase: 'copying' | 'moved'; at: number; bots: Array<{ id: string; presence: BotPresence }>; schedules: string[] }

export interface MoveOutDeps {
  store: () => Store
  logs: () => LogStore | undefined
  attachments: () => AttachmentsPort | undefined
  schedule: () => ScheduleService | undefined
  notifyFlags: (owner: OwnerId) => Promise<ReadonlySet<string>>
  workspacesRoot: string
  skillsRoot: string
  file: string
  name: string
  /** Chats that work or wait for an answer now. */
  running: () => number
}

/** What the person reads before they decide. */
export interface MovePreview {
  object: 'move.out'
  state: 'here' | 'copying' | 'moved'
  id: string | null
  to: string | null
  at: number | null
  bots: string[]
  goes: { bots: number; chats: number; agents: number; projects: number; skills: number; schedules: number; bytes: number }
  /** Names of what has to be set up again on the server. */
  stays: { keys: string[]; servers: string[]; channels: string[]; addons: string[]; sandboxes: number; folders: string[] }
  running: number
}

export async function everything<T extends { id: string }>(list: (q: ListQuery) => Promise<OAIListResponse<T>>): Promise<T[]> {
  const all: T[] = []
  for (let after: string | undefined; ;) {
    const page = await list({ limit: 100, order: 'asc', ...(after === undefined ? {} : { after }) })
    all.push(...page.data)
    if (!page.has_more || page.last_id === null) return all
    after = page.last_id
  }
}

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')

export class MoveOut {
  readonly #deps: MoveOutDeps
  constructor(deps: MoveOutDeps) { this.#deps = deps }

  #state(): OutState | undefined { try { return JSON.parse(readFileSync(this.#deps.file, 'utf8')) as OutState } catch { return undefined } }
  #write(state: OutState | undefined): void {
    const { file } = this.#deps
    if (state === undefined) { rmSync(file, { force: true }); return }
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 })
    renameSync(`${file}.tmp`, file)
  }

  #home(owner: OwnerId): string { return join(this.#deps.workspacesRoot, directorySegment(owner, 'owner')) }

  async #sessions(owner: OwnerId): Promise<SessionIndexRow[]> {
    const rows: SessionIndexRow[] = []
    for (let cursor: string | undefined; ;) {
      const page = await this.#deps.store().sessions.list({ owner, limit: 100, ...(cursor === undefined ? {} : { cursor }) } as Parameters<Store['sessions']['list']>[0])
      rows.push(...page.data)
      if (page.nextCursor === null) return rows
      cursor = page.nextCursor
    }
  }

  async #schedules(owner: OwnerId): Promise<Array<{ entry: ScheduleCatalogEntry; sessionId: string }>> {
    const catalog = await this.#deps.schedule()?.catalog() ?? []
    const owners = await this.#deps.store().sessions.ownersOf([...new Set(catalog.flatMap(candidateSessionIds))])
    return catalog.flatMap((entry) => { const found = ownerOf(entry, owners); return found?.owner === owner && entry.status !== 'ended' ? [{ entry, sessionId: found.sessionId }] : [] })
  }

  /** The chats' logs and those of their subagents, a parent before its children. */
  async #logs(rows: readonly SessionIndexRow[]) {
    const all = await this.#deps.logs()?.list() ?? []
    const taken = new Map<string, typeof all[number]['header']>()
    const wanted = new Set(rows.map(row => row.id))
    for (let grew = true; grew;) {
      grew = false
      for (const { header } of all) {
        const id = String(header.id)
        if (taken.has(id) || !(wanted.has(id) || (header.parentSession !== undefined && taken.has(String(header.parentSession))))) continue
        taken.set(id, header)
        grew = true
      }
    }
    return taken
  }

  /** Folders among the person's chat folders that their chats work in. */
  #folders(owner: OwnerId, cwds: Iterable<string | undefined>): { mine: string[]; elsewhere: string[] } {
    const home = this.#home(owner)
    const mine = new Set<string>()
    const elsewhere = new Set<string>()
    for (const cwd of cwds) {
      if (cwd === undefined || cwd === '') continue
      const top = cwd.startsWith(home + sep) ? relative(home, cwd).split(sep)[0]! : undefined
      if (top === undefined) { if (!cwd.startsWith('/workspace')) elsewhere.add(cwd) } else if (!top.startsWith('sandbox-')) mine.add(top)
    }
    return { mine: [...mine], elsewhere: [...elsewhere] }
  }

  async * #files(dir: string): AsyncGenerator<{ path: string; bytes: number; run: boolean }> {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { if (!SKIPPED.has(entry.name)) yield* this.#files(path) } else if (entry.isFile()) {
        const info = await lstat(path).catch(() => undefined)
        if (info !== undefined) yield { path, bytes: info.size, run: (info.mode & 0o111) !== 0 && process.platform !== 'win32' }
      }
    }
  }

  async preview(owner: OwnerId): Promise<MovePreview> {
    const store = this.#deps.store()
    const state = this.#state()
    const [bots, agents, projects, skills, rows, schedules, secrets, servers, addons, environments] = await Promise.all([
      everything(q => store.bots.list(owner, q)), everything(q => store.agents.list(owner, q)),
      everything(q => store.projects.list({ owner, status: 'all', ...q } as never)), store.skills.list(owner), this.#sessions(owner), this.#schedules(owner),
      store.secrets.list(owner, ''), everything(q => store.mcpServers.list(owner, q)), everything(q => store.addons.list(owner, q)), everything(q => store.environments.list(owner, q)),
    ])
    const logs = await this.#logs(rows)
    const folders = this.#folders(owner, [...[...logs.values()].map(header => header.cwd), ...projects.map(project => join(this.#home(owner), project.id))])
    let bytes = 0
    for (const top of folders.mine) for await (const file of this.#files(join(this.#home(owner), top))) bytes += file.bytes
    const own = bots.filter(bot => bot.id !== AGENTRY_BOT_ID)
    const channels = await store.channelConfigs.list().catch(() => [])
    return {
      object: 'move.out', state: state === undefined ? 'here' : state.phase, id: state?.id ?? null, to: state?.to ?? null, at: state?.at ?? null,
      bots: own.map(bot => bot.name),
      goes: { bots: own.length, chats: rows.length, agents: agents.length - bots.length, projects: projects.length, skills: skills.length, schedules: schedules.length, bytes },
      stays: {
        keys: secrets.map(one => one.name), servers: servers.map(one => one.server_label), addons: addons.map(one => one.manifest.name),
        channels: channels.map(one => one.provider), sandboxes: environments.filter(one => one.provider === 'sandbox').length, folders: folders.elsewhere,
      },
      running: this.#deps.running(),
    }
  }

  /** Pause everything here and say what comes. */
  async begin(owner: OwnerId, id: string, to: string): Promise<Manifest> {
    const running = this.#deps.running()
    if (running > 0) throw new AgentsApiRequestError(`${String(running)} ${running === 1 ? 'chat is' : 'chats are'} still working or waiting for you. Finish or stop ${running === 1 ? 'it' : 'them'} first.`, 409, 'chats_running')
    if (this.#state() !== undefined) await this.goOn(owner)
    const store = this.#deps.store()
    const [bots, schedules] = await Promise.all([everything(q => store.bots.list(owner, q)), this.#schedules(owner)])
    this.#write({
      id, to, phase: 'copying', at: Math.floor(Date.now() / 1000),
      bots: bots.filter(bot => bot.presence !== 'paused').map(bot => ({ id: bot.id, presence: 'available' })),
      schedules: schedules.filter(one => one.entry.status === 'active').map(one => String(one.entry.id)),
    })
    for (const bot of bots) if (bot.presence !== 'paused') await store.bots.update(owner, bot.id, { ...bot, presence: 'paused' })
    await this.#setSchedules(schedules, new Set(this.#state()!.schedules), false)
    await this.#deps.logs()?.flush()
    return { format: MOVE_FORMAT, from: this.#deps.name, root: this.#home(owner), sessions: [...(await this.#logs(await this.#sessions(owner))).keys()] }
  }

  async #setSchedules(all: ReadonlyArray<{ entry: ScheduleCatalogEntry }>, ids: ReadonlySet<string>, active: boolean): Promise<void> {
    const service = this.#deps.schedule()
    for (const { entry } of all) {
      if (!ids.has(String(entry.id))) continue
      // One that cannot run any more (its chat is gone) does not hold up the others.
      try { await service?.edit({ id: entry.id, action: 'update', patch: { active } }) } catch (error) { if (!active) throw error }
    }
  }

  #require(id: string): OutState {
    const state = this.#state()
    if (state === undefined || state.id !== id) throw new AgentsApiRequestError('This move is over', 409, 'move_over')
    return state
  }

  /** Everything, one record at a time; a record is made only when the reader wants the next one. */
  async * read(owner: OwnerId, id: string): AsyncGenerator<Line> {
    const state = this.#require(id)
    const store = this.#deps.store()
    const was = new Set(state.schedules)
    const rows = await this.#sessions(owner)
    const byId = new Map(rows.map(row => [row.id, row]))
    const logs = await this.#logs(rows)

    for (const v of await everything(q => store.botDepartments.list(owner, q))) yield { k: 'department', v }
    const projects = await everything(q => store.projects.list({ owner, status: 'all', ...q } as never)) as OAIProject[]
    for (const v of projects) yield { k: 'project', v }
    const agents = await everything(q => store.agents.list(owner, q))
    for (const v of agents) yield { k: 'agent', v }
    for (const v of await everything(q => store.bots.list(owner, q))) yield { k: 'bot', v: { ...v, presence: state.bots.some(bot => bot.id === v.id) ? 'available' : 'paused' } }
    for (const agent of agents) {
      for (const v of (await store.agentNotes.list(owner, agent.id)).reverse()) yield { k: 'note', v }
      const [counters, proposals] = [await store.learningLedger.getState(owner, agent.id, 'counters', ''), await store.learningLedger.listState(owner, agent.id, 'proposal')]
      if (counters !== undefined || proposals.length > 0) yield { k: 'ledger', agent: agent.id, counters, proposals }
    }
    for (const v of await store.skills.list(owner)) {
      const dir = skillDir(this.#deps.skillsRoot, v)
      const files: MovedFile[] = []
      for await (const file of this.#files(dir)) files.push({ path: relative(dir, file.path).split(sep).join('/'), data: base64(await readFile(file.path)) })
      if (files.length === 0) continue
      yield { k: 'skill', v, files }
      for (const one of await store.skillVersions.list(owner, v.id)) yield { k: 'skill_version', v: one }
    }

    const home = this.#home(owner)
    // A project's files lie in a folder with its id, beside the chats'.
    for (const top of this.#folders(owner, [...[...logs.values()].map(header => header.cwd), ...projects.map(project => join(home, project.id))]).mine) {
      for await (const file of this.#files(join(home, top))) {
        const path = relative(home, file.path)
        const handle = await open(file.path, 'r').catch(() => undefined)
        if (handle === undefined) continue
        try {
          const piece = Buffer.alloc(PIECE)
          for (let first = true; ; first = false) {
            const { bytesRead } = await handle.read(piece, 0, PIECE, null)
            if (bytesRead === 0 && !first) break
            yield { k: 'data', path, data: base64(piece.subarray(0, bytesRead)), first, run: file.run }
            if (bytesRead < PIECE) break
          }
        } finally { await handle.close() }
      }
    }

    const sent = new Set<string>()
    for (const [sessionId, header] of logs) {
      const handle = await this.#deps.logs()!.open(sessionId, 'read')
      try {
        const row = byId.get(sessionId)
        const start: Line = { k: 'session', header, inherited: Number(handle.inheritedEventCount), ...(row === undefined ? {} : { row }) }
        let begun = false
        for (let offset = 0; ;) {
          const page = (await handle.read(offset, EVENTS)).events
          // Pictures and files first: the chat names them.
          for (const line of await this.#attachments(page, sent)) yield line
          if (!begun) { yield start; begun = true }
          if (page.length > 0) yield { k: 'events', id: sessionId, events: [...page] }
          offset += page.length
          if (page.length < EVENTS) break
        }
        yield { k: 'session_end', id: sessionId }
      } finally { await handle.close() }
      const row = byId.get(sessionId)
      if (row === undefined) continue
      for (const v of await store.appEdits.list(owner, sessionId)) yield { k: 'edit', v }
      if (row.agentId !== null) {
        const { total } = await store.learningData.edge(owner, row.agentId, sessionId, 'head', 1)
        if (total > 0) yield { k: 'docs', agent: row.agentId, session: sessionId, rows: (await store.learningData.edge(owner, row.agentId, sessionId, 'head', total)).rows.map(({ role, text }) => ({ role, text })) }
      }
    }
    for (let after: string | undefined; ;) {
      const page = await store.files.list(owner, { limit: 100, status: 'attached', ...(after === undefined ? {} : { after }) })
      for (const v of page.data) if (v.sessionId !== null && byId.has(v.sessionId)) yield { k: 'file', v }
      if (!page.hasMore) break
      after = page.data.at(-1)!.id
    }
    for (const v of await everything(q => store.rooms.list(owner, q))) {
      yield { k: 'room', v }
      for (const message of await store.roomMessages.forRoom(owner, v.id, 1_000_000)) yield { k: 'message', v: message }
    }
    const flags = await this.#deps.notifyFlags(owner)
    for (const { entry, sessionId } of await this.#schedules(owner)) {
      yield { k: 'schedule', title: entry.title, prompt: entry.prompt, timing: toWireTiming(entry), session: sessionId, active: was.has(String(entry.id)), notify: flags.has(String(entry.id)) }
    }
  }

  /** Every stored picture or file that these events name and that was not sent yet. */
  async #attachments(events: readonly unknown[], sent: Set<string>): Promise<Line[]> {
    const lines: Line[] = []
    const store = this.#deps.attachments()
    const look = async (value: unknown): Promise<void> => {
      if (Array.isArray(value)) { for (const one of value) await look(one); return }
      if (value === null || typeof value !== 'object') return
      const ref = value as { attachmentId?: unknown; mediaType?: unknown; name?: unknown; bytes?: unknown }
      if (typeof ref.attachmentId === 'string' && typeof ref.bytes === 'number') {
        const image = typeof ref.mediaType === 'string'
        const key = `${ref.attachmentId}\n${image ? '' : String(ref.name)}`
        if (!sent.has(key) && store !== undefined) {
          sent.add(key)
          try {
            const pieces: Uint8Array[] = []
            if (image) pieces.push((await store.readImage(ref as never)).data)
            else for await (const piece of store.readFileStream(ref as never)) pieces.push(piece)
            lines.push({ k: 'attachment', kind: image ? 'image' : 'file', id: ref.attachmentId, media_type: String(ref.mediaType ?? ''), name: String(ref.name ?? ''), data: base64(Buffer.concat(pieces)) })
          } catch { /* Gone here too: the chat shows that, on both sides. */ }
        }
      }
      for (const one of Object.values(value)) await look(one)
    }
    await look(events)
    return lines
  }

  /** The switch: from now on the server works. */
  async done(owner: OwnerId, id: string): Promise<void> {
    const state = this.#require(id)
    this.#write({ ...state, phase: 'moved' })
    const store = this.#deps.store()
    for (const { id: bot } of state.bots) {
      const row = await store.bots.get(owner, bot)
      if (row !== undefined) await store.bots.update(owner, bot, { ...row, moved_to: state.to })
    }
  }

  /** Everything here works again: the move was broken off, or undone. */
  async goOn(owner: OwnerId): Promise<void> {
    const state = this.#state()
    if (state === undefined) return
    const store = this.#deps.store()
    for (const { id, presence } of state.bots) {
      const row = await store.bots.get(owner, id)
      if (row === undefined) continue
      const { moved_to: _moved, ...bot } = row
      await store.bots.update(owner, id, { ...bot, presence })
    }
    // The move stays noted until the schedules run again too: at the start of the API their service comes later than we do.
    if (state.schedules.length > 0 && this.#deps.schedule() === undefined) throw new Error('The schedules are not ready yet')
    await this.#setSchedules(await this.#schedules(owner), new Set(state.schedules), true)
    this.#write(undefined)
  }

  #again(owner: OwnerId, id: string): void {
    setTimeout(() => {
      const state = this.#state()
      if (state?.id === id && state.phase === 'copying') void this.goOn(owner).catch(() => { this.#again(owner, id) })
    }, AGAIN_MS).unref()
  }

  /** At the start of the API: a move that never got to its switch is over. */
  async recover(owner: OwnerId): Promise<boolean> {
    const state = this.#state()
    if (state?.phase !== 'copying') return false
    try { await this.goOn(owner) } catch { this.#again(owner, state.id) }
    return true
  }
}
