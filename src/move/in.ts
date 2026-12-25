/**
 * The server's side of moving a person's bots here. The copy arrives in numbered parts and stays paused until the person
 * starts it. Each record is written down before it is made, so a copy that was broken off can always be taken away again,
 * also after a restart.
 *
 * What arrives is the person's own, but it is not trusted: every record gets this owner and a new id, files stay below the
 * person's own folder, and what a chat's log says about its fence, its approvals and its folder is not taken over.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { appendFile, chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import type { ScheduleService, ScheduleTiming } from '@deepseek-ai/dsh-schedule'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { AGENTRY_BOT_ID } from '../agent-kind.ts'
import { ensureAgentryBot } from '../agentry-bot.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import { directorySegment } from '../environment/local.ts'
import { AgentsApiRequestError } from '../errors.ts'
import type { AttachmentsPort } from '../files/attached.ts'
import { removeSkill, skillDir, writeSkill } from '../skills/disk.ts'
import { packageFromFiles } from '../skills/package.ts'
import { SkillNameTakenError, type Store } from '../store/store.ts'
import type { BotPresence, OAIAgent } from '../types.ts'
import { Mapper } from './mapper.ts'
import { everything } from './out.ts'
import { MOVE_FORMAT, type Line, type LogHandle, type LogStore, type Manifest } from './records.ts'

const LONGEST_LINE = 96 * 1024 * 1024
/** What a log says about where and how freely a chat may work; the server decides that itself. */
const NOT_TAKEN = new Set(['sandbox/mode', 'permission/preset', 'approval/policy', 'working-directory/change', 'workspace-root/change'])

type Kind = 'department' | 'project' | 'agent' | 'bot' | 'note' | 'skill' | 'log' | 'session' | 'room' | 'dir' | 'schedule'
interface Waiting { title: string; prompt: string; timing: unknown; session: string; active: boolean; notify: boolean; id?: string }

export interface MoveSummary {
  bots: Array<{ id: string; name: string; handle: string; new_name?: string }>
  chats: number
  agents: number
  projects: number
  skills: number
  schedules: Array<{ title: string; active: boolean }>
  /** Agents and bots whose model this server does not have. */
  models: Array<{ name: string; model: string }>
  /** Agents and bots that used servers from the computer's Plugins. */
  servers: string[]
}

export interface MoveRecord {
  object: 'move.in'
  id: string
  owner: OwnerId
  from: string
  state: 'receiving' | 'ready' | 'started' | 'stopped'
  created_at: number
  summary: MoveSummary
  /** What each bot was before it was paused. */
  presence: Record<string, BotPresence>
  schedules: Waiting[]
}

export interface MoveInDeps {
  store: () => Store
  logs: () => LogStore | undefined
  attachments: () => AttachmentsPort | undefined
  schedule: () => ScheduleService | undefined
  notify: (owner: OwnerId, scheduleId: string) => Promise<void>
  workspacesRoot: string
  skillsRoot: string
  reservedSkills: () => ReadonlySet<string>
  /** The folder this server keeps its moves in. */
  dir: string
  defaultModel: () => string
  /** The agent's model, when this server cannot run it. */
  missingModel: (agent: OAIAgent) => Promise<string | undefined>
  discardSession: (owner: OwnerId, id: string) => Promise<void>
  /** Removes DSH's logs of these sessions. */
  forgetLogs: (ids: readonly string[]) => Promise<void>
  changed: (owner: OwnerId) => void
}

interface Receiving { mapper: Mapper; next: number; rest: Buffer; handles: Map<string, LogHandle>; tail: Promise<unknown>; sent: Set<string>; dirs: Set<string>; crown: boolean; skills: Set<string> }

const refused = (message: string, code = 'bad_move'): AgentsApiRequestError => new AgentsApiRequestError(message, 400, code)

export class MoveIn {
  readonly #deps: MoveInDeps
  readonly #live = new Map<string, Receiving>()
  constructor(deps: MoveInDeps) { this.#deps = deps }

  #file(id: string): string { return join(this.#deps.dir, `${id}.json`) }
  #journal(id: string): string { return join(this.#deps.dir, `${id}.made`) }
  #save(record: MoveRecord): void {
    mkdirSync(this.#deps.dir, { recursive: true, mode: 0o700 })
    writeFileSync(`${this.#file(record.id)}.tmp`, JSON.stringify(record), { mode: 0o600 })
    renameSync(`${this.#file(record.id)}.tmp`, this.#file(record.id))
  }
  #read(id: string): MoveRecord | undefined { try { return JSON.parse(readFileSync(this.#file(id), 'utf8')) as MoveRecord } catch { return undefined } }

  list(owner?: OwnerId): MoveRecord[] {
    if (!existsSync(this.#deps.dir)) return []
    return readdirSync(this.#deps.dir).filter(name => /^mv_[0-9a-f]{32}\.json$/u.test(name)).flatMap((name) => {
      const record = this.#read(name.slice(0, -5))
      return record !== undefined && (owner === undefined || record.owner === owner) ? [record] : []
    }).sort((a, b) => b.created_at - a.created_at)
  }

  #get(owner: OwnerId, id: string): MoveRecord {
    const record = /^mv_[0-9a-f]{32}$/u.test(id) ? this.#read(id) : undefined
    if (record === undefined || record.owner !== owner) throw new AgentsApiRequestError('No such move', 404, 'resource_not_found')
    return record
  }

  async begin(owner: OwnerId, id: string, manifest: Manifest): Promise<MoveRecord> {
    if (!/^mv_[0-9a-f]{32}$/u.test(id) || existsSync(this.#file(id))) throw refused('Field "id" must be a new move id')
    if (manifest.format !== MOVE_FORMAT) throw refused('This server and the desktop app are too far apart in version. Update both.', 'move_format')
    if (typeof manifest.root !== 'string' || typeof manifest.from !== 'string' || !Array.isArray(manifest.sessions) || manifest.sessions.some(one => typeof one !== 'string')) throw refused('The start of a move is not complete')
    if (this.#deps.logs() === undefined) throw new AgentsApiRequestError('This server does not keep chats', 501, 'move_unavailable')
    const home = join(this.#deps.workspacesRoot, directorySegment(owner, 'owner'))
    const mapper = new Mapper(`${id}\n${owner}`, manifest.root, home)
    for (const session of manifest.sessions) if (mapper.id(session) === session) mapper.learn(session)
    // One at a time: what an earlier try left behind goes first.
    for (const old of this.list(owner)) if (old.state === 'receiving' || old.state === 'ready') await this.remove(owner, old.id)
    const record: MoveRecord = {
      object: 'move.in', id, owner, from: manifest.from.slice(0, 100), state: 'receiving', created_at: Math.floor(Date.now() / 1000),
      summary: { bots: [], chats: 0, agents: 0, projects: 0, skills: 0, schedules: [], models: [], servers: [] }, presence: {}, schedules: [],
    }
    this.#save(record)
    this.#live.set(id, { mapper, next: 0, rest: Buffer.alloc(0), handles: new Map(), tail: Promise.resolve(), sent: new Set(manifest.sessions), dirs: new Set(), crown: false, skills: new Set() })
    this.#records.set(id, record)
    return record
  }
  readonly #records = new Map<string, MoveRecord>()

  /** A piece of the stream of lines. The same piece may be sent again when its answer was lost. */
  async part(owner: OwnerId, id: string, number: number, bytes: Buffer): Promise<{ next: number }> {
    this.#get(owner, id)
    const live = this.#live.get(id)
    const record = this.#records.get(id)
    if (live === undefined || record === undefined) throw new AgentsApiRequestError('This server was started again in the middle of the move', 409, 'move_over')
    const run = live.tail.then(async () => {
      if (number === live.next - 1) return
      if (number !== live.next) throw refused(`Part ${String(live.next)} comes next`, 'move_order')
      let from = 0
      let rest = live.rest.length === 0 ? bytes : Buffer.concat([live.rest, bytes])
      for (let end = rest.indexOf(10); end !== -1; end = rest.indexOf(10, from)) {
        if (end > from) await this.#take(owner, record, live, JSON.parse(rest.subarray(from, end).toString('utf8')) as Line)
        from = end + 1
      }
      rest = Buffer.from(rest.subarray(from))
      if (rest.length > LONGEST_LINE) throw refused('One record is too large')
      live.rest = rest
      live.next += 1
    })
    live.tail = run
    await run
    return { next: live.next }
  }

  /** Written down first, made after. */
  #made(id: string, kind: Kind, what: string): void { appendFileSync(this.#journal(id), `${JSON.stringify([kind, what])}\n`, { mode: 0o600 }) }

  async #take(owner: OwnerId, record: MoveRecord, live: Receiving, line: Line): Promise<void> {
    const store = this.#deps.store()
    const { mapper } = live
    const { id: move, summary } = record
    const now = Math.floor(Date.now() / 1000)
    switch (line.k) {
      case 'department': {
        const v = { ...mapper.value(line.v), owner_id: owner }
        this.#made(move, 'department', v.id)
        await store.botDepartments.create(owner, v)
        return
      }
      case 'project': {
        // Its place was a folder or a sandbox of the computer.
        const v = { ...mapper.value(line.v), environment: null }
        this.#made(move, 'project', v.id)
        await store.projects.create(owner, v)
        summary.projects += 1
        return
      }
      case 'agent': {
        if (line.v.id === AGENTRY_BOT_ID) { await ensureAgentryBot(store, owner, this.#deps.defaultModel()); live.crown = true; return }
        const { built_in: _own, ...v } = mapper.value(line.v)
        if (v.id === line.v.id) throw refused('An agent has no id')
        if (Array.isArray(v.mcp_servers) && v.mcp_servers.length > 0) { v.mcp_servers = []; summary.servers.push(v.name ?? 'Agent') }
        const model = await this.#deps.missingModel(v)
        if (model !== undefined) summary.models.push({ name: v.name ?? 'Agent', model })
        this.#made(move, 'agent', v.id)
        await store.agents.create(owner, v)
        if (v.metadata['kind'] !== 'bot') summary.agents += 1
        return
      }
      case 'bot': {
        if (line.v.id === AGENTRY_BOT_ID) return
        const { computer_kind: _kind, computer_service: _service, computer_folder: _folder, environment_id: _environment, moved_to: _moved, presence, ...v } = mapper.value(line.v)
        const taken = new Set((await everything(q => store.bots.list(owner, q))).map(bot => bot.handle))
        let handle = v.handle
        for (let n = 2; taken.has(handle); n++) handle = `${v.handle}-${String(n)}`
        const name = handle === v.handle ? v.name : `${v.name} ${handle.slice(v.handle.length + 1)}`
        this.#made(move, 'bot', v.id)
        // The bots' computer, like every new bot.
        await store.bots.create(owner, { ...v, name, handle, owner_id: owner, bot_id: v.id, presence: 'paused', computer_kind: 'shared', created_at: now, updated_at: now })
        record.presence[v.id] = presence === 'paused' ? 'paused' : 'available'
        summary.bots.push({ id: v.id, name: line.v.name, handle, ...(name === line.v.name ? {} : { new_name: name }) })
        return
      }
      case 'note': {
        const v = { ...mapper.value(line.v), owner }
        this.#made(move, 'note', `${v.agent_id}\n${v.id}`)
        await store.agentNotes.insert(v)
        return
      }
      case 'ledger': {
        const agent = mapper.id(line.agent)
        if (agent === AGENTRY_BOT_ID) return
        if (line.counters !== undefined) await store.learningLedger.mutateState(owner, agent, 'counters', '', () => mapper.value(line.counters))
        for (const one of line.proposals) {
          const v = mapper.value(one) as { id?: unknown }
          if (typeof v.id === 'string') await store.learningLedger.mutateState(owner, agent, 'proposal', v.id, () => ({ ...v, principal: { kind: 'owner', id: owner } }))
        }
        return
      }
      case 'skill': {
        const row = { ...mapper.value(line.v), owner, name: line.v.name }
        const files = line.files.map(file => ({ path: file.path, bytes: new Uint8Array(Buffer.from(file.data, 'base64')) }))
        this.#made(move, 'skill', row.id)
        for (let n = 1; ; n++) {
          const name = n === 1 ? line.v.name : `${line.v.name.slice(0, 60)}-${String(n)}`
          const named = n === 1 ? files : files.map(file => (file.path === 'SKILL.md' ? { ...file, bytes: new TextEncoder().encode(new TextDecoder().decode(file.bytes).replace(/^name:.*$/mu, `name: ${name}`)) } : file))
          const pkg = packageFromFiles(named, this.#deps.reservedSkills(), name)
          try { await store.skills.insert({ ...row, name, content_hash: pkg.contentHash, has_scripts: pkg.hasScripts }) } catch (error: unknown) { if (error instanceof SkillNameTakenError && n < 50) continue; throw error }
          await writeSkill(skillDir(this.#deps.skillsRoot, { ...row, name }), pkg)
          break
        }
        summary.skills += 1
        return
      }
      case 'skill_version': await store.skillVersions.insert({ ...mapper.value(line.v), owner }); return
      case 'attachment': {
        const data = new Uint8Array(Buffer.from(line.data, 'base64'))
        const port = this.#deps.attachments()
        if (port === undefined) return
        try {
          const ref = line.kind === 'image'
            ? await port.saveImage({ data, mediaType: line.media_type as 'image/png' })
            : await port.saveFileStream({ name: line.name, data: (async function* () { yield data })() })
          mapper.stored(line.id, ref)
        } catch { /* Too large or not allowed here: the chat goes on without it. */ }
        return
      }
      case 'session': {
        if (!live.sent.has(String(line.header.id))) throw refused('A chat was not announced')
        const id = mapper.id(String(line.header.id))
        const cwd = (line.header.cwd === undefined ? undefined : mapper.path(line.header.cwd)) ?? join(this.#deps.workspacesRoot, directorySegment(owner, 'owner'), id)
        this.#dir(move, live, owner, cwd)
        await mkdir(cwd, { recursive: true })
        this.#made(move, 'log', id)
        const header = { ...mapper.value(line.header), id: SessionId(id), cwd }
        live.handles.set(id, await this.#deps.logs()!.create(header, line.inherited > 0 || header.isSeeded ? { inheritedEventCount: line.inherited } : {}))
        if (line.row === undefined) return
        const { row } = line
        const body = row.body === null ? null : { ...mapper.value(row.body), environment: { type: 'local' as const, workspace_directory: cwd }, vault_ids: [] }
        this.#made(move, 'session', id)
        await store.sessions.insert({
          ...mapper.value({ agentId: row.agentId, projectId: row.projectId, lastError: row.lastError, model: row.model, reasoningEffort: row.reasoningEffort }),
          id, ownerId: owner, dshSessionId: id, environmentId: null, status: row.status === 'failed' ? 'failed' : 'idle', body, createdAt: new Date(row.createdAt), updatedAt: new Date(row.updatedAt),
        })
        summary.chats += 1
        return
      }
      case 'events': {
        const handle = live.handles.get(mapper.id(line.id))
        if (handle === undefined) throw refused('Words of a chat that did not begin')
        await handle.append(line.events.map((event) => {
          if (!NOT_TAKEN.has(event.type)) return { ...mapper.value(event), type: event.type } as SessionEvent
          return { type: `plugin:agentry/not-moved`, seq: event.seq, time: event.time, data: { was: event.type }, ignorable: true } as unknown as SessionEvent
        }))
        return
      }
      case 'session_end': {
        const id = mapper.id(line.id)
        const handle = live.handles.get(id)
        live.handles.delete(id)
        await handle?.flush()
        await handle?.close()
        return
      }
      case 'edit': await store.appEdits.put({ ...mapper.value(line.v), owner }); return
      case 'file': {
        const v = line.v
        await store.files.insert({ ...mapper.value({ id: v.id, name: v.name, mediaType: v.mediaType, bytes: v.bytes, sha256: v.sha256, sessionId: v.sessionId, attachment: v.attachment, workspacePath: v.workspacePath }), status: 'attached', ownerId: owner, createdAt: new Date(v.createdAt), attachedAt: v.attachedAt === null ? null : new Date(v.attachedAt) })
        return
      }
      case 'docs': await store.learningData.indexMessages(owner, mapper.id(line.agent), mapper.id(line.session), line.rows.map(row => ({ role: row.role, text: mapper.text(row.text) }))); return
      case 'room': {
        const { computer: _computer, ...v } = mapper.value(line.v)
        this.#made(move, 'room', v.id)
        await store.rooms.create(owner, { ...v, owner_id: owner, busy: false })
        return
      }
      case 'message': {
        const { queued: _queued, ...v } = mapper.value(line.v)
        await store.roomMessages.create(owner, v.action !== undefined && v.action.status === undefined ? { ...v, action: { ...v.action, status: 'cancelled' } } : v)
        return
      }
      case 'schedule': {
        record.schedules.push({ title: line.title, prompt: mapper.text(line.prompt), timing: line.timing, session: mapper.id(line.session), active: line.active, notify: line.notify })
        summary.schedules.push({ title: line.title, active: line.active })
        return
      }
      case 'data': {
        const path = mapper.inside(line.path)
        if (path === undefined) return
        this.#dir(move, live, owner, path)
        const bytes = Buffer.from(line.data, 'base64')
        if (!line.first) { await appendFile(path, bytes); return }
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, bytes)
        if (line.run) await chmod(path, 0o755)
        return
      }
      default: throw refused('This server does not know one of the records. Update it first.', 'move_format')
    }
  }

  /** The folder below the person's own that `path` is in: taken away again with the copy. */
  #dir(move: string, live: Receiving, owner: OwnerId, path: string): void {
    const top = relative(join(this.#deps.workspacesRoot, directorySegment(owner, 'owner')), path).split(sep)[0]!
    if (live.dirs.has(top)) return
    live.dirs.add(top)
    this.#made(move, 'dir', top)
  }

  async finish(owner: OwnerId, id: string): Promise<MoveRecord> {
    const record = this.#get(owner, id)
    if (record.state !== 'receiving') return record
    const live = this.#live.get(id)
    const mine = this.#records.get(id)
    if (live === undefined || mine === undefined) throw new AgentsApiRequestError('This server was started again in the middle of the move', 409, 'move_over')
    await live.tail
    if (live.rest.length > 0 || live.handles.size > 0) throw refused('The move is not complete')
    mine.state = 'ready'
    this.#save(mine)
    this.#live.delete(id)
    this.#records.delete(id)
    this.#deps.changed(owner)
    return mine
  }

  /** The copy begins to work. May be asked again when the answer was lost. */
  async start(owner: OwnerId, id: string): Promise<MoveRecord> {
    const record = this.#get(owner, id)
    if (record.state === 'started') return record
    if (record.state === 'receiving') throw refused('The move is not complete')
    const store = this.#deps.store()
    const service = this.#deps.schedule()
    for (const one of record.schedules) {
      if (one.id !== undefined) { if (one.active) await this.#setActive(one.id, true); continue }
      if (service === undefined || !one.active && one.id === undefined && record.state === 'stopped') continue
      try {
        const entry = await service.create({ title: one.title, prompt: one.prompt, timing: one.timing as ScheduleTiming, target: { kind: 'session', sessionId: SessionId(one.session) } }, SessionId(one.session))
        one.id = String(entry.id)
        this.#made(id, 'schedule', one.id)
        this.#save(record)
        if (!one.active) await this.#setActive(one.id, false)
        if (one.notify) await this.#deps.notify(owner, one.id)
      } catch { /* A time that has passed, or one this server does not take: it is not made. */ }
    }
    for (const [bot, presence] of Object.entries(record.presence)) {
      const row = await store.bots.get(owner, bot)
      if (row !== undefined) await store.bots.update(owner, bot, { ...row, presence })
    }
    record.state = 'started'
    this.#save(record)
    return record
  }

  /** Undo: the copy rests, and nothing of it is deleted. */
  async stop(owner: OwnerId, id: string): Promise<MoveRecord> {
    const record = this.#get(owner, id)
    if (record.state !== 'started') return record
    const store = this.#deps.store()
    for (const bot of Object.keys(record.presence)) {
      const row = await store.bots.get(owner, bot)
      if (row !== undefined) await store.bots.update(owner, bot, { ...row, presence: 'paused' })
    }
    for (const one of record.schedules) if (one.id !== undefined) await this.#setActive(one.id, false)
    record.state = 'stopped'
    this.#save(record)
    return record
  }

  async #setActive(id: string, active: boolean): Promise<void> {
    const service = this.#deps.schedule()
    const entry = (await service?.catalog())?.find(one => String(one.id) === id)
    if (entry !== undefined && entry.status !== 'ended') await service!.edit({ id: entry.id, action: 'update', patch: { active } })
  }

  /** Takes a copy away that never began to work. */
  async remove(owner: OwnerId, id: string): Promise<void> {
    const record = this.#get(owner, id)
    if (record.state === 'started' || record.state === 'stopped') throw new AgentsApiRequestError('These bots work here already', 409, 'move_started')
    const live = this.#live.get(id)
    this.#live.delete(id)
    this.#records.delete(id)
    await live?.tail.catch(() => undefined)
    for (const handle of live?.handles.values() ?? []) await handle.close().catch(() => undefined)
    const store = this.#deps.store()
    const lines = existsSync(this.#journal(id)) ? readFileSync(this.#journal(id), 'utf8').split('\n').filter(line => line !== '') : []
    const made = lines.flatMap((line) => { try { return [JSON.parse(line) as [Kind, string]] } catch { return [] } })
    const each = async (kind: Kind, go: (what: string) => Promise<unknown>): Promise<void> => { for (const [of, what] of made) if (of === kind) await go(what) }
    await each('room', async (room) => {
      for (const message of await store.roomMessages.forRoom(owner, room, 1_000_000)) await store.roomMessages.delete(owner, message.id)
      await store.rooms.delete(owner, room)
    })
    await each('session', session => this.#deps.discardSession(owner, session))
    await this.#deps.forgetLogs(made.flatMap(([kind, what]) => (kind === 'log' ? [what] : [])))
    await each('skill', async (skill) => {
      const row = await store.skills.get(skill, owner)
      if (row === undefined) return
      await store.skills.delete(skill, owner)
      await removeSkill(skillDir(this.#deps.skillsRoot, row))
    })
    await each('note', (what) => { const [agent, note] = what.split('\n'); return store.agentNotes.delete(owner, agent!, note!) })
    await each('bot', bot => store.bots.delete(owner, bot))
    await each('agent', async (agent) => {
      await store.agentNotes.deleteAll(owner, agent)
      await store.learningLedger.deleteAgent(owner, agent)
      await store.learningData.deleteAgent(owner, agent)
      await store.agents.delete(owner, agent)
    })
    await each('project', project => store.projects.delete(owner, project))
    await each('department', department => store.botDepartments.delete(owner, department))
    const home = join(this.#deps.workspacesRoot, directorySegment(owner, 'owner'))
    await each('dir', dir => rm(join(home, directorySegment(dir, 'folder')), { recursive: true, force: true, maxRetries: 3 }))
    rmSync(this.#file(id), { force: true })
    rmSync(this.#journal(id), { force: true })
    this.#deps.changed(owner)
  }

  /** At the start of the API: a copy that did not arrive whole goes. */
  async recover(): Promise<number> {
    const broken = this.list().filter(record => record.state === 'receiving')
    for (const record of broken) await this.remove(record.owner, record.id)
    return broken.length
  }
}
