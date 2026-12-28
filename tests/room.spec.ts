/** The locked room a chat's brain works in on the server, with the real bubblewrap where it is there. */
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { chmod, mkdir } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { chatBrain } from '../src/coding/chat-brain.ts'
import { setCodingHost } from '../src/coding/host.ts'
import { DEFAULT_CLAUDE_CODE_VERSION } from '../src/coding/claude-code.ts'
import { roomState, Rooms, Turns, type RoomsOptions } from '../src/coding/room.ts'
import type { SubprocessService } from '../src/coding/run.ts'
import { hostWith } from './support/coding-host.ts'

const root = (): string => mkdtempSync(join(tmpdir(), 'rooms-'))
const signal = (): AbortSignal => new AbortController().signal

/** Puts a script in the place of the agent's program. */
const pretend = (script: string) => async (_spec: string, dir: string): Promise<void> => {
  const file = join(dir, 'node_modules', '@anthropic-ai', `claude-code-linux-${process.arch}`, 'claude')
  await mkdir(dirname(file), { recursive: true })
  writeFileSync(file, script)
  await chmod(file, 0o755)
}

/** Rooms of a server where the program is installed. */
async function ready(options: RoomsOptions): Promise<Rooms> {
  const rooms = new Rooms(options)
  await rooms.program('claude-code')
  return rooms
}

async function read(subprocess: SubprocessService, cwd: string, script: string): Promise<string> {
  const child = subprocess.spawn({ argv: ['bash', '-lc', script], cwd, stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' } }) as { stdout: NodeJS.ReadableStream; stderr: NodeJS.ReadableStream; done: Promise<unknown> }
  let out = ''
  child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString() })
  child.stderr.on('data', (chunk: Buffer) => { out += chunk.toString() })
  await Promise.all([child.done, new Promise(end => child.stdout.on('close', end))])
  return out.trim()
}

const canLock = await new Rooms({ workspacesRoot: root() }).works()

describe.skipIf(!canLock)('a room on the server', () => {
  afterEach(() => { setCodingHost(undefined); delete process.env['ROOM_SECRET'] })

  it('holds the chat\'s folder and the agent\'s own home, and nothing else of the server', async () => {
    const workspacesRoot = root()
    const workspace = join(workspacesRoot, 'o1', 'sess_1')
    const other = join(workspacesRoot, 'o1', 'sess_2')
    await mkdir(workspace, { recursive: true })
    await mkdir(other, { recursive: true })
    writeFileSync(join(other, 'theirs.txt'), 'x')
    process.env['ROOM_SECRET'] = 'server-key'
    const rooms = await ready({ workspacesRoot, download: pretend('#!/bin/sh\necho program') })
    await rooms.enter('sess_1', 'claude-code', workspace, signal(), undefined, async (room) => {
      expect(await read(room, workspace, 'claude; pwd; echo hi > made.txt; echo kept > ~/kept; echo note > /tmp/note; env')).toMatch(new RegExp(`^program\\n${workspace}\\n(?![\\s\\S]*server-key)`, 'u'))
      expect(readFileSync(join(workspace, 'made.txt'), 'utf8')).toBe('hi\n')
      for (const path of [homedir(), join(other, 'theirs.txt'), join(workspacesRoot, '.brains'), process.cwd()]) expect(await read(room, workspace, `test -e '${path}' && echo seen || echo hidden`)).toBe('hidden')
      expect(await read(room, workspace, `ls /proc | grep -cx ${String(process.pid)}`)).toBe('0')
      expect(await read(room, workspace, 'touch /usr/x 2>&1 | grep -o "Read-only"')).toBe('Read-only')
    })
    // A link left in its home cannot move what the server writes for the next message.
    symlinkSync(join(other, 'theirs.txt'), join(roomState(workspacesRoot, 'sess_1'), 'home', 'passwd'))
    await rooms.enter('sess_1', 'claude-code', workspace, signal(), undefined, async (room) => { expect(await read(room, workspace, 'cat ~/kept /tmp/note; whoami')).toBe('kept\nnote\nagent') })
    expect(readFileSync(join(other, 'theirs.txt'), 'utf8')).toBe('x')
  })

  it('ends with everything started in it', async () => {
    const workspacesRoot = root()
    const stop = new AbortController()
    await (await ready({ workspacesRoot, download: pretend('') })).enter('sess_1', 'claude-code', workspacesRoot, signal(), undefined, async (room) => {
      const child = room.spawn({ argv: ['bash', '-c', '(sleep 2; touch late) & sleep 30'], cwd: workspacesRoot, signal: stop.signal, stdio: {} }) as { done: Promise<unknown> }
      setTimeout(() => { stop.abort() }, 300)
      await child.done
    })
    await new Promise(settle => setTimeout(settle, 2300))
    expect(existsSync(join(workspacesRoot, 'late'))).toBe(false)
  })

  it('is where a chat without a sandbox gets its answer', async () => {
    const workspacesRoot = root()
    setCodingHost(hostWith({ credential: async () => 'token', secretsInReach: async () => ['KEY'] }))
    const answer = '{"type":"result","subtype":"success","is_error":false,"result":"Hello."}'
    const brain = chatBrain('claude-code', {
      chatOf: async () => ({ owner: 'o1', cwd: workspacesRoot, sandboxId: undefined, agent: { instructions: null }, about: [] }),
      rooms: await ready({ workspacesRoot, download: pretend(`#!/bin/sh\ncat > asked.txt\necho "$CLAUDE_CODE_OAUTH_TOKEN" > token.txt\necho '${answer}'\n`) }),
      keepPlan: async () => undefined, warn: () => undefined,
    })
    const end = await brain.answer({ chat: 'sess_1', text: 'Hi', signal: signal() }, { step: () => undefined, session: () => undefined })
    expect(end).toMatchObject({ ok: true, answer: 'Hello.' })
    expect(readFileSync(join(workspacesRoot, 'asked.txt'), 'utf8')).toContain('Hi')
    expect(readFileSync(join(workspacesRoot, 'token.txt'), 'utf8')).toBe('token\n')
  })
})

describe('the program', () => {
  it('is only there after someone installed it, says why it failed, and is gone when removed', async () => {
    let online = false
    const rooms = new Rooms({ workspacesRoot: root(), latest: async () => undefined, download: async (spec, dir) => { if (!online) throw new Error('no network'); await pretend('')(spec, dir) } })
    expect(await rooms.state('claude-code')).toEqual({ state: 'absent' })
    await expect(rooms.enter('sess_1', 'claude-code', '/tmp', signal(), undefined, async () => undefined)).rejects.toThrow('not installed on this server')
    rooms.install('claude-code')
    expect(await rooms.state('claude-code')).toEqual({ state: 'installing' })
    await expect.poll(() => rooms.state('claude-code')).toEqual({ state: 'absent', error: expect.stringContaining('no network') as string })
    online = true
    rooms.install('claude-code')
    await expect.poll(() => rooms.state('claude-code')).toEqual({ state: 'installed', version: DEFAULT_CLAUDE_CODE_VERSION })
    await rooms.remove('claude-code')
    expect(await rooms.state('claude-code')).toEqual({ state: 'absent' })
  })

  it('is brought to the newest version when asked, stays in use meanwhile, and is not put back by the next run', async () => {
    let latest: string | undefined
    let arrive = (): void => undefined
    const workspacesRoot = root()
    const options: RoomsOptions = { workspacesRoot, latest: async () => latest, download: async (spec, dir) => { if (spec.endsWith('@99.1.0')) await new Promise<void>((done) => { arrive = done }); await pretend(spec)(spec, dir) } }
    await ready(options)
    latest = '99.1.0'
    const rooms = new Rooms(options)
    expect(await rooms.state('claude-code')).toEqual({ state: 'installed', version: DEFAULT_CLAUDE_CODE_VERSION, latest })
    rooms.install('claude-code')
    expect(await rooms.state('claude-code')).toMatchObject({ state: 'installed', updating: true })
    expect(await rooms.program('claude-code')).toContain(DEFAULT_CLAUDE_CODE_VERSION)
    await expect.poll(() => { arrive(); return rooms.state('claude-code') }).toEqual({ state: 'installed', version: latest })
    expect(await new Rooms(options).program('claude-code')).toContain('/99.1.0/')
  })

  it('is downloaded once, also when two chats ask at the same time, and again after a failure', async () => {
    let times = 0
    const rooms = new Rooms({ workspacesRoot: root(), download: async (spec, dir) => {
      times += 1
      if (times === 1) throw new Error('no network')
      expect(spec).toMatch(/^@anthropic-ai\/claude-code@\d/u)
      await pretend('')(spec, dir)
    } })
    await expect(rooms.program('claude-code')).rejects.toThrow('could not be downloaded to the server: no network')
    const [one, two] = await Promise.all([rooms.program('claude-code'), rooms.program('claude-code')])
    expect(one).toBe(two)
    await rooms.program('claude-code')
    expect(times).toBe(2)
  })
})

describe('turns', () => {
  it('wait for a free place, and a stopped one leaves the line', async () => {
    const turns = new Turns(1)
    const first = await turns.take(signal())
    const stop = new AbortController()
    const second = turns.take(stop.signal)
    const third = turns.take(signal())
    stop.abort(new Error('stopped'))
    await expect(second).rejects.toThrow('stopped')
    first()
    first()
    const last = await third
    let entered = false
    const fourth = turns.take(signal()).then((give) => { entered = true; return give })
    await Promise.resolve()
    expect(entered).toBe(false)
    last()
    await fourth
  })
})
