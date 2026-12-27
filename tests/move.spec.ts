/** Moving bots from a computer to a server: one working copy at any point, both sides' names kept, nothing outside the person's folder. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AGENTRY_BOT_ID } from '../src/agent-kind.ts'
import { ensureAgentryBot } from '../src/agentry-bot.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { createBlankBot } from '../src/bot-records.ts'
import { MoveIn } from '../src/move/in.ts'
import { Mapper } from '../src/move/mapper.ts'
import { MoveOut } from '../src/move/out.ts'
import type { LogStore } from '../src/move/records.ts'
import { skillDir, writeSkill } from '../src/skills/disk.ts'
import { packageFromEditor } from '../src/skills/package.ts'
import { openSqliteStore } from '../src/store/sqlite/open.ts'

const ME = ownerId('local')
const ANN = ownerId('ann')
const hex = (c: string): string => c.repeat(32)
const MOVE = `mv_${hex('1')}`

/** DSH's session storage, in memory. */
function logStore() {
  const all = new Map<string, { header: any; inherited: number; events: any[] }>()
  const handle = (id: string) => {
    const one = all.get(id)!
    return {
      header: one.header, inheritedEventCount: one.inherited,
      read: async (offset = 0, length = 1e9) => ({ events: one.events.slice(offset, offset + length) }),
      append: async (events: readonly unknown[]) => { one.events.push(...events) }, flush: async () => undefined, close: async () => undefined,
    }
  }
  const logs = {
    flush: async () => undefined, list: async () => [...all.values()].map(({ header }) => ({ header })), open: async (id: string) => handle(id),
    create: async (header: any, options: { inheritedEventCount?: number } = {}) => { if (all.has(header.id)) throw new Error('exists'); all.set(header.id, { header, inherited: options.inheritedEventCount ?? 0, events: [] }); return handle(header.id) },
  } as unknown as LogStore
  return { all, logs }
}

/** DSH's schedule service, as far as a move uses it. */
function scheduler() {
  const all: any[] = []
  const service = {
    catalog: async () => all,
    create: async ({ target, timing, ...rest }: any) => { const entry = { id: `s${String(all.length)}`, status: 'active', kind: 'every', everySeconds: timing.every_seconds, target, involvedSessionIds: [], ...rest }; all.push(entry); return entry },
    edit: async ({ id, patch }: any) => { all.find(one => one.id === id).status = patch.active ? 'active' : 'paused' },
  } as any
  return { all, service }
}

async function side(owner: typeof ME) {
  const root = mkdtempSync(join(tmpdir(), 'move-'))
  const store = await openSqliteStore(':memory:')
  await store.ensureOwner(owner)
  await ensureAgentryBot(store, owner, 'm')
  return { root, store, ...logStore(), schedules: scheduler(), workspacesRoot: join(root, 'workspaces'), skillsRoot: join(root, 'skills') }
}

async function both() {
  const pc = await side(ME)
  const server = await side(ANN)
  const chat = `sess_${hex('a')}`
  const cwd = join(pc.workspacesRoot, 'local', chat)
  mkdirSync(cwd, { recursive: true })
  writeFileSync(join(cwd, 'plan.txt'), 'the plan')
  const wren = await createBlankBot(pc.store, ME, { model: 'm', name: 'Wren' })
  await createBlankBot(server.store, ANN, { model: 'm', name: 'Wren' })
  await pc.store.agentNotes.insert({ id: `note_${hex('b')}`, owner: ME, agent_id: AGENTRY_BOT_ID, kind: 'user', content: 'likes tea', status: 'active', source_session_id: null, created_at: 1, updated_at: 1 })
  const agent = (await pc.store.agents.get(ME, wren.id))!
  await pc.store.sessions.insert({ id: chat, ownerId: ME, agentId: wren.id, environmentId: 'env_x', projectId: null, dshSessionId: chat, status: 'idle', lastError: null, model: 'm', reasoningEffort: null, body: { agent, environment: { type: 'local', workspace_directory: cwd }, metadata: { bot_id: wren.id }, vault_ids: ['v'] }, createdAt: new Date(1000), updatedAt: new Date(2000) })
  const child = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  pc.all.set(chat, { header: { version: 4, id: chat, createdAt: 1, cwd, isSeeded: false }, inherited: 0, events: [
    { type: 'user/message', seq: 0, time: 1, data: { text: `see ${cwd}/plan.txt and ${child}` } }, { type: 'sandbox/mode', seq: 1, time: 1, data: { mode: 'danger-full-access' } },
  ] })
  pc.all.set(child, { header: { version: 4, id: child, createdAt: 1, cwd, parentSession: chat, origin: 'subagent', isSeeded: false }, inherited: 0, events: [] })
  const pkg = packageFromEditor({ name: 'tidy', description: 'Tidies', body: 'Do it.' }, new Set())
  for (const [where, owner] of [[pc, ME], [server, ANN]] as const) {
    const row = { id: `skill_${hex(where === pc ? 'c' : 'd')}`, owner, scope: 'library' as const, agent_id: null, name: 'tidy', description: 'Tidies', source: 'editor' as const, origin: null, content_hash: pkg.contentHash, has_scripts: false, status: 'active' as const, created_at: 1, updated_at: 1 }
    await where.store.skills.insert(row)
    await writeSkill(skillDir(where.skillsRoot, row), pkg)
  }
  await pc.schedules.service.create({ title: 'Morning', prompt: 'News', timing: { every_seconds: 60 }, target: { kind: 'session', sessionId: chat } })
  const outOf = (hasSchedules = () => true) => new MoveOut({ store: () => pc.store, logs: () => pc.logs, attachments: () => undefined, schedule: () => (hasSchedules() ? pc.schedules.service : undefined), notifyFlags: async () => new Set(), workspacesRoot: pc.workspacesRoot, skillsRoot: pc.skillsRoot, file: join(pc.root, 'out.json'), name: 'Laptop', running: () => 0 })
  const into = () => new MoveIn({
    store: () => server.store, logs: () => server.logs, attachments: () => undefined, schedule: () => server.schedules.service, notify: async () => undefined, workspacesRoot: server.workspacesRoot, skillsRoot: server.skillsRoot,
    reservedSkills: () => new Set(), dir: join(server.root, 'moves'), defaultModel: () => 'm', missingModel: async one => one.model ?? undefined,
    discardSession: async (owner, id) => { await server.store.sessions.delete(id, owner) }, forgetLogs: async (ids) => { for (const id of ids) server.all.delete(id) }, changed: () => undefined,
  })
  /** What the desktop app does, in small parts that cut lines anywhere; `parts` ends it early. */
  const copy = async (out: MoveOut, to: MoveIn, parts = Infinity): Promise<void> => {
    await to.begin(ANN, MOVE, await out.begin(ME, MOVE, 'Office'))
    let bytes = Buffer.alloc(0)
    for await (const line of out.read(ME, MOVE)) bytes = Buffer.concat([bytes, Buffer.from(`${JSON.stringify(line)}\n`)])
    for (let at = 0, n = 0; at < bytes.length && n < parts; at += 700, n++) { await to.part(ANN, MOVE, n, bytes.subarray(at, at + 700)); if (n === 2) await to.part(ANN, MOVE, n, bytes.subarray(at, at + 700)) }
  }
  const working = async () => ({
    pc: (await pc.store.bots.get(ME, wren.id))!.presence !== 'paused' && pc.schedules.all[0].status === 'active',
    server: (await server.store.bots.list(ANN, { limit: 50 })).data.some(bot => bot.handle === 'wren-2' && bot.presence !== 'paused') && server.schedules.all.some(one => one.status === 'active'),
  })
  return { pc, server, wren, chat, cwd, child, outOf, into, copy, working }
}

describe('moving bots to a server', () => {
  it('brings the bots, their chats, files, memory and skills; both names stay; the copy rests until it is started; Undo turns it round', async () => {
    const t = await both()
    const [out, into] = [t.outOf(), t.into()]
    await t.copy(out, into)
    const { summary } = await into.finish(ANN, MOVE)
    expect(await t.working()).toEqual({ pc: false, server: false })
    expect(summary).toMatchObject({ chats: 1, skills: 1, schedules: [{ title: 'Morning', active: true }], models: [{ name: 'Wren', model: 'm' }] })
    expect(summary.bots).toEqual([{ id: expect.any(String), name: 'Wren', handle: 'wren-2', new_name: 'Wren 2' }])
    const handles = (await t.server.store.bots.list(ANN, { limit: 50 })).data.map(bot => bot.handle).sort()
    expect(handles).toEqual(['agentry', 'wren', 'wren-2'])
    expect((await t.server.store.skills.list(ANN)).map(row => row.name).sort()).toEqual(['tidy', 'tidy-2'])
    expect((await t.server.store.agentNotes.list(ANN, AGENTRY_BOT_ID)).map(note => note.content)).toEqual(['likes tea'])

    const row = (await t.server.store.sessions.list({ owner: ANN, limit: 10 })).data[0]!
    expect(row).toMatchObject({ agentId: summary.bots[0]!.id, environmentId: null, body: { metadata: { bot_id: summary.bots[0]!.id }, vault_ids: [] } })
    const folder = join(t.server.workspacesRoot, 'ann', row.id)
    expect(readFileSync(join(folder, 'plan.txt'), 'utf8')).toBe('the plan')
    const log = t.server.all.get(row.id)!
    const child = [...t.server.all.values()].find(one => one.header.parentSession === row.id)!
    expect(log.header.cwd).toBe(folder)
    expect(log.events[0].data.text).toBe(`see ${folder}/plan.txt and ${child.header.id}`)
    expect(child.header.id).not.toBe(t.child)
    // The server decides how freely a chat works.
    expect(JSON.stringify(log.events)).not.toContain('danger-full-access')

    await out.done(ME, MOVE)
    await into.start(ANN, MOVE)
    expect(await t.working()).toEqual({ pc: false, server: true })
    expect((await t.pc.store.bots.get(ME, t.wren.id))!.moved_to).toBe('Office')
    await expect(into.remove(ANN, MOVE)).rejects.toThrow('work here already')
    await into.stop(ANN, MOVE)
    await out.goOn(ME)
    expect(await t.working()).toEqual({ pc: true, server: false })
    expect((await t.pc.store.bots.get(ME, t.wren.id))!.moved_to).toBeUndefined()
  })

  it('broken off anywhere, the computer goes on and the server keeps nothing of it', async () => {
    const t = await both()
    const before = { bots: (await t.server.store.bots.list(ANN, { limit: 50 })).data.length, logs: t.server.all.size }
    for (const parts of [1, 4, 9, 15, Infinity]) {
      await t.copy(t.outOf(), t.into(), parts)
      // Both were started again: what they know is on disk only.
      expect(await t.outOf().recover(ME)).toBe(true)
      expect(await t.into().recover()).toBe(1)
      expect(await t.working()).toEqual({ pc: true, server: false })
      expect({ bots: (await t.server.store.bots.list(ANN, { limit: 50 })).data.length, logs: t.server.all.size }).toEqual(before)
      expect((await t.server.store.sessions.list({ owner: ANN, limit: 10 })).data).toEqual([])
      expect((await t.server.store.skills.list(ANN)).map(row => row.name)).toEqual(['tidy'])
      expect(await t.server.store.agentNotes.list(ANN, AGENTRY_BOT_ID)).toEqual([])
      expect(existsSync(join(t.server.workspacesRoot, 'ann')) ? (await import('node:fs')).readdirSync(join(t.server.workspacesRoot, 'ann')) : []).toEqual([])
    }
    await expect(t.outOf().done(ME, MOVE)).rejects.toThrow('over')

    // The schedule service of a computer that was started again comes later than we do.
    await t.copy(t.outOf(), t.into(), 4)
    let ready = false
    expect(await t.outOf(() => ready).recover(ME)).toBe(true)
    expect(await t.working()).toEqual({ pc: false, server: false })
    ready = true
    await expect.poll(async () => (await t.working()).pc, { timeout: 3000 }).toBe(true)
  })

  it('never leaves the person\'s folder, also with the paths of a Windows computer', () => {
    const map = new Mapper('x', 'C:\\Users\\a\\Agentry\\local', '/srv/ann')
    const chat = `sess_${hex('a')}`
    expect(map.path(`C:\\Users\\a\\Agentry\\local\\${chat}\\in\\a.txt`)).toBe(`/srv/ann/${map.id(chat)}/in/a.txt`)
    expect(map.inside(`${chat}\\a.txt`)).toBe(`/srv/ann/${map.id(chat)}/a.txt`)
    for (const bad of ['..\\x', `${chat}\\..\\..\\x`, '../../etc/passwd', `${chat}/../../x`, '']) expect(map.inside(bad)).toBeUndefined()
    // A folder that chats share does not land in one the server already uses.
    expect(map.inside('this-computer\\a.txt')).toMatch(/^\/srv\/ann\/moved-[0-9a-f]{8}-this-computer\/a\.txt$/u)
    expect(map.path('C:\\Users\\a\\Agentry\\localother\\x')).toBeUndefined()
  })
})
