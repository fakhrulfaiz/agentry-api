/** Putting a turn's files back, with a real git: on this machine, and through the sandbox's scripts run by a local bash. */
import { execFile, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChangesRecorder, type ChangesRecorderDeps, type RestoreResult } from '../src/history/changes-recorder.ts'
import { hostShadow, hostStore, type HostLimits } from '../src/history/host-shadow.ts'
import { sandboxShadow, shadowDir, type SandboxTarget } from '../src/history/sandbox-changes.ts'

const made: string[] = []
afterEach(() => { for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true }) })

const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'undo-'))
  made.push(dir)
  return dir
}

const put = (root: string, path: string, content: string | Buffer): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), content)
}

/** Every file, link and folder under `root` with what it holds, the folder's own `.git` left out. */
function picture(root: string, at = ''): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of readdirSync(join(root, at))) {
    if (name === '.git') continue
    const path = at === '' ? name : `${at}/${name}`
    const info = lstatSync(join(root, path))
    if (info.isSymbolicLink()) out[path] = `link ${readlinkSync(join(root, path))}`
    else if (info.isDirectory()) Object.assign(out, { [`${path}/`]: 'folder' }, picture(root, path))
    else out[path] = `${(info.mode & 0o100) === 0 ? 'file' : 'program'} ${readFileSync(join(root, path)).toString('base64')}`
  }
  return out
}

const shell: SandboxTarget['exec'] = script => new Promise((resolve) => {
  execFile('bash', ['-c', script], { maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => { resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : 1, stdout, stderr }) })
})

let chats = 0
const idle = async (): Promise<boolean> => false

function chat(kind: 'host' | 'sandbox', options: { dir?: string; undoDir?: string; limits?: HostLimits; deps?: Partial<ChangesRecorderDeps> } = {}) {
  const dir = options.dir ?? temp()
  const undoDir = options.undoDir ?? temp()
  const id = `sess_undo_${String(process.pid)}_${String(++chats)}`
  if (kind === 'sandbox') made.push(shadowDir(id))
  const warn = vi.fn()
  const make = (): ChangesRecorder => new ChangesRecorder({
    target: async session => kind === 'host' ? hostShadow(undoDir, session, dir, options.limits) : sandboxShadow(session, { dir, exec: shell }, 'env_1'),
    warn,
    ...(kind === 'host' ? { saved: hostStore(undoDir) } : {}),
    ...options.deps,
  })
  let recorder = make()
  let turns = 0
  return {
    dir,
    undoDir,
    id,
    warn,
    get recorder() { return recorder },
    restart() { recorder = make() },
    /** One turn whose answer does `work`. */
    async turn(work: () => void): Promise<string> {
      const turnId = `turn_${String(++turns)}`
      recorder.start(id, turnId)
      await recorder.ready(id)
      work()
      recorder.end(id)
      await recorder.settled(id)
      return turnId
    },
    undo: (turnId: string, force = false): Promise<RestoreResult> => recorder.restore(id, turnId, 'undo', force, idle),
    redo: (turnId: string, force = false): Promise<RestoreResult> => recorder.restore(id, turnId, 'redo', force, idle),
  }
}

const ODD = ['with space.txt', 'quo"te\'s.txt', 'new\nline.txt', 'ünïcode-文.txt', '-dash.txt', 'star*[1].txt', '$(touch pwned).txt']

describe.each(['host', 'sandbox'] as const)('undo on the %s target', (kind) => {
  it('puts back exactly what the answer changed, and redo brings it again', async () => {
    const it_ = chat(kind)
    const { dir } = it_
    put(dir, '.git/config', 'the project\'s own')
    put(dir, '.gitattributes', '* text=auto eol=lf\n')
    put(dir, '.gitignore', 'secret.env\n')
    put(dir, 'secret.env', 'was here before')
    put(dir, 'crlf.txt', 'one\r\ntwo\r\n')
    put(dir, 'gone.txt', 'deleted by the answer\n')
    put(dir, 'old-name.txt', 'renamed\n')
    put(dir, 'logo.bin', Buffer.from([0, 1, 2, 255]))
    put(dir, 'run.sh', '#!/bin/sh\n')
    chmodSync(join(dir, 'run.sh'), 0o755)
    put(dir, 'plain.sh', 'x\n')
    put(dir, 'private.key', 'old\n')
    chmodSync(join(dir, 'private.key'), 0o600)
    put(dir, 'was-file', 'a file that becomes a folder\n')
    put(dir, 'was-folder/inner.txt', 'a folder that becomes a file\n')
    symlinkSync('crlf.txt', join(dir, 'link'))
    symlinkSync('gone.txt', join(dir, 'dropped-link'))
    for (const name of ODD) put(dir, name, `before ${name}\n`)
    put(dir, 'untouched.txt', 'same\n')
    const before = picture(dir)

    const turnId = await it_.turn(() => {
      put(dir, 'crlf.txt', 'one\nchanged\r\n')
      unlinkSync(join(dir, 'gone.txt'))
      renameSync(join(dir, 'old-name.txt'), join(dir, 'new-name.txt'))
      put(dir, 'logo.bin', Buffer.from([0, 9, 9]))
      chmodSync(join(dir, 'run.sh'), 0o644)
      chmodSync(join(dir, 'plain.sh'), 0o755)
      put(dir, 'private.key', 'new\n')
      unlinkSync(join(dir, 'was-file'))
      put(dir, 'was-file/child.txt', 'x\n')
      rmSync(join(dir, 'was-folder'), { recursive: true })
      put(dir, 'was-folder', 'now a file\n')
      unlinkSync(join(dir, 'link'))
      symlinkSync('logo.bin', join(dir, 'link'))
      unlinkSync(join(dir, 'dropped-link'))
      symlinkSync('/etc/hosts', join(dir, 'new-link'))
      for (const name of ODD) put(dir, name, `after ${name}\n`)
      put(dir, 'made/deep/new.txt', 'new\n')
      // Showing an ignored file must not make Undo delete it.
      put(dir, '.gitignore', '')
    })
    const after = picture(dir)
    expect(await it_.recorder.turn(it_.id, turnId)).toMatchObject({ undo: 'ready' })
    expect((await it_.recorder.turn(it_.id, turnId))!.summary.files.map(file => file.path)).not.toContain('secret.env')

    expect(await it_.undo(turnId)).toEqual({ ok: true })
    expect(picture(dir)).toEqual(before)
    expect(readFileSync(join(dir, '.git/config'), 'utf8')).toBe('the project\'s own')
    expect(existsSync(join(dir, 'made'))).toBe(false)
    expect(existsSync(join(dir, 'pwned'))).toBe(false)
    if (kind === 'host') expect(lstatSync(join(dir, 'private.key')).mode & 0o777).toBe(0o600)
    expect((await it_.recorder.turn(it_.id, turnId))!.undo).toBe('undone')
    // Asked twice: nothing more happens.
    expect(await it_.undo(turnId)).toEqual({ ok: true })

    expect(await it_.redo(turnId)).toEqual({ ok: true })
    expect(picture(dir)).toEqual(after)
    expect((await it_.recorder.turn(it_.id, turnId))!.undo).toBe('ready')
  }, 60_000)

  it('leaves a file that changed since, until told to, and redo brings that change back', async () => {
    const it_ = chat(kind)
    const { dir } = it_
    put(dir, 'a.txt', 'a1\n')
    put(dir, 'b.txt', 'b1\n')
    const turnId = await it_.turn(() => { put(dir, 'a.txt', 'a2\n'); put(dir, 'b.txt', 'b2\n'); put(dir, 'folder/c.txt', 'c\n') })
    put(dir, 'a.txt', 'mine\n')
    // A file the answer made is a folder of the person's now.
    unlinkSync(join(dir, 'folder/c.txt'))
    put(dir, 'folder/c.txt/own.txt', 'own\n')
    const mine = picture(dir)

    expect(await it_.undo(turnId)).toEqual({ ok: false, code: 'files_changed', files: ['a.txt', 'folder/c.txt/own.txt'] })
    expect(picture(dir)).toEqual(mine)
    expect(await it_.undo(turnId, true)).toEqual({ ok: true })
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('a1\n')
    expect(readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('b1\n')
    expect(await it_.redo(turnId)).toEqual({ ok: true })
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('mine\n')
    expect(readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('b2\n')
  }, 60_000)

  it('never writes through a link that leads out of the folder', async () => {
    const it_ = chat(kind)
    const { dir } = it_
    const outside = temp()
    put(outside, 'f.txt', 'outside\n')
    put(dir, 'd/f.txt', 'inside\n')
    const turnId = await it_.turn(() => { put(dir, 'd/f.txt', 'changed\n') })
    rmSync(join(dir, 'd'), { recursive: true })
    symlinkSync(outside, join(dir, 'd'))
    expect(await it_.undo(turnId)).toMatchObject({ ok: false, code: 'files_changed' })
    await it_.undo(turnId, true)
    expect(readFileSync(join(outside, 'f.txt'), 'utf8')).toBe('outside\n')
    expect(readdirSync(outside)).toEqual(['f.txt'])
    expect(lstatSync(join(dir, 'd')).isDirectory()).toBe(true)

    // The same when the link is one the folder's ignore rules hide.
    const other = chat(kind)
    put(other.dir, 'd/f.txt', 'inside\n')
    const second = await other.turn(() => { put(other.dir, 'd/f.txt', 'changed\n') })
    rmSync(join(other.dir, 'd'), { recursive: true })
    put(other.dir, '.gitignore', 'd\n')
    symlinkSync(outside, join(other.dir, 'd'))
    await other.undo(second, true)
    expect(readFileSync(join(outside, 'f.txt'), 'utf8')).toBe('outside\n')
    expect(readdirSync(outside)).toEqual(['f.txt'])
  }, 60_000)

  it('leaves a repository inside the folder alone, also one without a commit', async () => {
    const it_ = chat(kind)
    const { dir } = it_
    put(dir, 'a.txt', '1\n')
    const turnId = await it_.turn(() => {
      put(dir, 'a.txt', '2\n')
      execFileSync('git', ['init', '-q', join(dir, 'app')])
      put(dir, 'app/main.js', 'x\n')
    })
    expect((await it_.recorder.turn(it_.id, turnId))!.undo).toBe('ready')
    expect(await it_.undo(turnId)).toEqual({ ok: true })
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('1\n')
    expect(readFileSync(join(dir, 'app/main.js'), 'utf8')).toBe('x\n')
  }, 60_000)

  it('tells the agent once, and nothing when undone and redone before it heard', async () => {
    const it_ = chat(kind)
    const { dir } = it_
    put(dir, 'a.txt', '1\n')
    const turnId = await it_.turn(() => { put(dir, 'a.txt', '2\n') })
    expect(await it_.recorder.takeHeard(it_.id)).toBeUndefined()
    await it_.undo(turnId)
    await it_.redo(turnId)
    expect(await it_.recorder.takeHeard(it_.id)).toBeUndefined()
    await it_.undo(turnId)
    const heard = (await it_.recorder.takeHeard(it_.id))!
    expect(heard.text).toBe('The person put back the files that your answer changed: "a.txt".')
    await heard.commit()
    expect(await it_.recorder.takeHeard(it_.id)).toBeUndefined()
    await it_.redo(turnId)
    expect((await it_.recorder.takeHeard(it_.id))!.text).toBe('The person brought your answer\'s changes back to these files: "a.txt".')
    await it_.undo(turnId)
    expect(await it_.recorder.takeHeard(it_.id)).toBeUndefined()
  }, 60_000)
})

describe('undo on this machine', () => {
  it('still knows after a restart, and waits for no turn to run', async () => {
    const it_ = chat('host')
    const { dir } = it_
    put(dir, 'a.txt', '1\n')
    const turnId = await it_.turn(() => { put(dir, 'a.txt', '2\n') })
    it_.restart()
    expect(await it_.recorder.turn(it_.id, turnId)).toMatchObject({ undo: 'ready', summary: { total: 1 } })
    expect(await it_.recorder.restore(it_.id, turnId, 'undo', false, async () => true)).toEqual({ ok: false, code: 'turn_running' })
    it_.recorder.start(it_.id, 'turn_next')
    expect(await it_.undo(turnId)).toEqual({ ok: false, code: 'turn_running' })
    it_.recorder.end(it_.id)
    expect(await it_.undo(turnId)).toEqual({ ok: true })
    it_.restart()
    expect((await it_.recorder.turn(it_.id, turnId))!.undo).toBe('undone')
    expect((await it_.recorder.takeHeard(it_.id))!.text).toContain('"a.txt"')
    expect(await it_.redo(turnId)).toEqual({ ok: true })
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('2\n')
  }, 60_000)

  it('does not copy a folder that is too big or a home folder, and says nothing about it', async () => {
    for (const limits of [{ files: 2, bytes: 1e9 }, { files: 100, bytes: 10 }]) {
      const it_ = chat('host', { limits })
      for (const name of ['a', 'b', 'c']) put(it_.dir, name, 'some bytes\n')
      const turnId = await it_.turn(() => { put(it_.dir, 'a', 'changed\n') })
      expect(await it_.recorder.turn(it_.id, turnId)).toBeUndefined()
      expect(it_.warn).not.toHaveBeenCalled()
    }
    const home = chat('host', { dir: homedir() })
    const turnId = await home.turn(() => {})
    expect(await home.recorder.turn(home.id, turnId)).toBeUndefined()
    expect(existsSync(join(home.undoDir, `${home.id}.git`))).toBe(false)
  }, 60_000)

  it('gives up on a turn whose first copy takes too long, and has the next one', async () => {
    const it_ = chat('host', { deps: { waitMs: { first: 0, later: 30_000 } } })
    put(it_.dir, 'a.txt', '1\n')
    const late = await it_.turn(() => { put(it_.dir, 'a.txt', '2\n') })
    expect(await it_.recorder.turn(it_.id, late)).toBeUndefined()
    const next = await it_.turn(() => { put(it_.dir, 'a.txt', '3\n') })
    expect((await it_.recorder.turn(it_.id, next))!.undo).toBe('ready')
    // Two at once run one after the other.
    expect(await Promise.all([it_.undo(next), it_.undo(next)])).toEqual([{ ok: true }, { ok: true }])
    expect(readFileSync(join(it_.dir, 'a.txt'), 'utf8')).toBe('2\n')
  }, 60_000)

  it('offers no undo where two chats worked in one folder at once, and drops copies after 14 days', async () => {
    let now = Date.now()
    const it_ = chat('host', { deps: { now: () => now } })
    put(it_.dir, 'a.txt', '1\n')
    it_.recorder.start('other', 'turn_1')
    await it_.recorder.ready('other')
    const shared = await it_.turn(() => { put(it_.dir, 'a.txt', '2\n') })
    expect((await it_.recorder.turn(it_.id, shared))!.undo).toBeNull()
    it_.recorder.end('other')
    await it_.recorder.settled('other')
    const alone = await it_.turn(() => { put(it_.dir, 'a.txt', '3\n') })
    expect((await it_.recorder.turn(it_.id, alone))!.undo).toBe('ready')
    now += 15 * 24 * 60 * 60 * 1000
    expect((await it_.recorder.turn(it_.id, alone))!.undo).toBeNull()
    await it_.recorder.sweep()
    expect(await it_.recorder.turn(it_.id, alone)).toBeUndefined()
    expect(readdirSync(it_.undoDir)).toEqual([])
  }, 60_000)

  it('removes the longest unused chat\'s copies when all of them are over the cap', async () => {
    const undoDir = temp()
    const first = chat('host', { undoDir })
    const others = [chat('host', { undoDir }), chat('host', { undoDir })]
    const turns: string[] = []
    for (const one of [first, ...others]) {
      put(one.dir, 'a.bin', randomBytes(400_000))
      turns.push(await one.turn(() => { put(one.dir, 'a.bin', randomBytes(10)) }))
    }
    // One recorder for all three, as in the API, with room for two.
    const recorder = new ChangesRecorder({
      target: async session => hostShadow(undoDir, session, [first, ...others].find(one => one.id === session)!.dir),
      warn: vi.fn(),
      saved: hostStore(undoDir, 1_000_000),
    })
    for (const [at, one] of [first, ...others].entries()) {
      expect((await recorder.turn(one.id, turns[at]!))!.undo).toBe('ready')
      for (const name of [`${one.id}.git`, `${one.id}.git/agentry-index`, `${one.id}.json`]) utimesSync(join(undoDir, name), 1000 + at, 1000 + at)
    }
    // Unused longest, but its turn is open: the next one goes instead.
    recorder.start(first.id, 'turn_open')
    await recorder.ready(first.id)
    await recorder.sweep()
    recorder.end(first.id)
    await recorder.settled(first.id)
    expect(await recorder.turn(others[0]!.id, turns[1]!)).toBeUndefined()
    for (const [at, one] of [[0, first], [2, others[1]!]] as const) {
      expect((await recorder.turn(one.id, turns[at]!))!.undo).toBe('ready')
      expect(await recorder.restore(one.id, turns[at]!, 'undo', false, idle)).toEqual({ ok: true })
    }
  }, 60_000)
})
