/**
 * The shadow repository of a chat that works on this machine (no sandbox): `<DSH home>/agentry/undo/<session>.git`,
 * which no agent can read (`local/private-paths.ts`), with the turn records in a JSON file beside it, so that they
 * outlive the process. Git is called directly with a list of arguments, never through a shell, with an environment
 * and settings of our own.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, parse } from 'node:path'
import { isUnder, privatePaths } from '../local/private-paths.ts'
import { sizeOf } from '../ops/session-files.ts'
import { ATTRIBUTES, EMPTY_REPOSITORY, EXCLUDES, gitSettings, safeName, TooBigError, TREE, type GitOptions, type GitResult, type Shadow } from './changes-shadow.ts'

export interface HostLimits { files: number; bytes: number }

/** A folder with more than this is not copied. */
export const HOST_LIMITS: HostLimits = { files: 20_000, bytes: 500 * 1024 * 1024 }

/** All chats' copies together; over this, the longest unused go. */
export const HOST_CAP = 5 * 1024 * 1024 * 1024

/** A snapshot that runs longer than this is ended. */
const SNAPSHOT_MS = 120_000
const MAX_OUTPUT = 32 * 1024 * 1024

export const hostRepository = (undoDir: string, sessionId: string): string => join(undoDir, `${safeName(sessionId)}.git`)
export const hostRecords = (undoDir: string, sessionId: string): string => join(undoDir, `${safeName(sessionId)}.json`)

let found: Promise<string | undefined> | undefined

/**
 * The full path of git, from absolute folders of PATH only: a bare name would let Windows start a `git.exe` that lies in
 * the chat's folder.
 */
export function findGit(source: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  for (const folder of (source['PATH'] ?? source['Path'] ?? '').split(delimiter)) {
    if (!isAbsolute(folder)) continue
    const path = join(folder, platform === 'win32' ? 'git.exe' : 'git')
    if (existsSync(path)) return path
  }
  return undefined
}

/** On macOS `/usr/bin/git` without the developer tools opens an installer instead of running. */
async function usableGit(): Promise<string | undefined> {
  const git = findGit()
  if (git === undefined || process.platform !== 'darwin' || git !== '/usr/bin/git') return git
  const selected = await run('/usr/bin/xcode-select', ['-p'], { env: {}, cwd: homedir(), timeoutMs: 5_000 }).catch(() => undefined)
  return selected?.code === 0 ? git : undefined
}

/** Only what a program needs to start: no keys and no settings of the server. */
const PASSED = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR']

function run(program: string, args: string[], options: { env: Record<string, string>; cwd: string; input?: string | undefined; timeoutMs: number; signal?: AbortSignal | undefined; maxBytes?: number | undefined; enough?: (chunk: Buffer) => boolean }): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd: options.cwd, env: options.env, stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true })
    const max = options.maxBytes ?? MAX_OUTPUT
    const chunks: Buffer[] = []
    let size = 0
    let stderr = ''
    let truncated = false
    const stop = (): void => { child.kill('SIGKILL') }
    const timer = setTimeout(stop, options.timeoutMs)
    options.signal?.addEventListener('abort', stop, { once: true })
    child.stdout!.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > max || options.enough?.(chunk) === true) { truncated = true; stop(); return }
      chunks.push(chunk)
    })
    child.stderr!.on('data', (chunk: Buffer) => { if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8') })
    child.stdin?.on('error', () => {})
    child.stdin?.end(options.input)
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('close', (code) => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', stop)
      resolve({ code: code ?? 1, stdout: Buffer.concat(chunks).toString('utf8'), stderr, ...(truncated ? { truncated } : {}) })
    })
  })
}

/** Refuses the folders that are never copied: a home, a root, and anything with keys or Agentry's own data in it. */
async function checkFolder(dir: string): Promise<void> {
  const real = async (path: string): Promise<string> => realpath(path).catch(() => path)
  if (parse(dir).root === dir) throw new TooBigError('a root folder is not copied')
  for (const home of [homedir(), process.env['AGENTRY_HOST_HOME']?.trim()]) {
    if (home && isUnder(await real(home), dir)) throw new TooBigError('a home folder is not copied')
  }
  if (privatePaths().some(entry => isUnder(entry.path, dir) || isUnder(dir, entry.path))) throw new TooBigError('a folder with private files is not copied')
}

/** @returns whether the listed files are within the limits; stops counting at either. */
async function withinLimits(dir: string, paths: readonly string[], limits: HostLimits): Promise<boolean> {
  if (paths.length > limits.files) return false
  let bytes = 0
  for (let at = 0; at < paths.length; at += 200) {
    const sizes = await Promise.all(paths.slice(at, at + 200).map(async (path) => {
      const info = await lstat(join(dir, path)).catch(() => undefined)
      return info?.isFile() === true ? info.size : 0
    }))
    bytes += sizes.reduce((sum, size) => sum + size, 0)
    if (bytes > limits.bytes) return false
  }
  return true
}

/**
 * @param folder - the folder the chat works in.
 * @returns the chat's shadow repository, or `undefined` where there is no git or no such folder.
 */
export async function hostShadow(undoDir: string, sessionId: string, folder: string, limits: HostLimits = HOST_LIMITS): Promise<Shadow | undefined> {
  found ??= usableGit()
  const git = await found
  if (git === undefined) return undefined
  const dir = await realpath(folder).catch(() => undefined)
  if (dir === undefined) return undefined
  const repo = hostRepository(undoDir, sessionId)
  const none = join(repo, 'agentry-none')
  const environment = (index: 'restore' | undefined): Record<string, string> => ({
    ...Object.fromEntries(PASSED.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]])),
    HOME: repo, XDG_CONFIG_HOME: repo, LC_ALL: 'C',
    GIT_DIR: repo, GIT_WORK_TREE: dir, GIT_INDEX_FILE: join(repo, index === 'restore' ? 'agentry-restore-index' : 'agentry-index'),
    ...gitSettings(none, join(repo, 'agentry-no-hooks')),
  })
  const call = (args: string[], options: GitOptions & { enough?: (chunk: Buffer) => boolean } = {}): Promise<GitResult> =>
    run(git, args, { env: environment(options.index), cwd: dir, input: options.input, timeoutMs: options.timeoutMs ?? 30_000, signal: options.signal, maxBytes: options.maxBytes, ...(options.enough === undefined ? {} : { enough: options.enough }) })

  const prepare = async (): Promise<void> => {
    if (!existsSync(join(repo, 'HEAD'))) {
      await mkdir(undoDir, { recursive: true, mode: 0o700 })
      const { GIT_WORK_TREE: _none, ...env } = environment(undefined)
      const made = await run(git, ['init', '-q', '--bare', '--template=', repo], { env, cwd: undoDir, timeoutMs: 30_000 })
      if (made.code !== 0) throw new Error(`git init failed: ${made.stderr.trim().slice(0, 200)}`)
    }
    await mkdir(join(repo, 'info'), { recursive: true })
    await writeFile(none, '')
    await writeFile(join(repo, 'info', 'attributes'), ATTRIBUTES)
    await writeFile(join(repo, 'info', 'exclude'), `${EXCLUDES.join('\n')}\n`)
    // Left by a git that was ended; only this process writes here, one job at a time.
    for (const name of ['agentry-index.lock', 'agentry-restore-index.lock']) await rm(join(repo, name), { force: true })
  }

  return {
    place: 'host',
    dir,
    persistent: true,
    keepsLinks: process.platform !== 'win32',
    async snapshot() {
      await checkFolder(dir)
      await prepare()
      const until = Date.now() + SNAPSHOT_MS
      let count = 0
      // What this snapshot would copy: everything the first time, then what is new or changed.
      const listed = await call(['ls-files', '-z', '--others', '--modified', '--exclude-standard'], {
        timeoutMs: SNAPSHOT_MS,
        enough: (chunk) => { for (const byte of chunk) if (byte === 0) count += 1; return count > limits.files },
      })
      if (listed.truncated === true || !await withinLimits(dir, [...new Set(listed.stdout.split('\0').filter(path => path !== ''))], limits)) throw new TooBigError('the folder is too big to copy')
      if (listed.code !== 0) throw new Error(`ls-files failed: ${listed.stderr.trim().slice(0, 200)}`)
      const add = (): Promise<GitResult> => call(['add', '-A', '--ignore-errors', '--', '.'], { timeoutMs: Math.max(1, until - Date.now()) })
      let added = await add()
      const empty = [...added.stderr.matchAll(EMPTY_REPOSITORY)].map(match => `/${match[1]!.replace(/[*?[\\]/g, '\\$&')}/`)
      if (added.code !== 0 && empty.length > 0) {
        await writeFile(join(repo, 'info', 'exclude'), `${[...EXCLUDES, ...empty].join('\n')}\n`)
        added = await add()
      }
      const wrote = await call(['write-tree'], { timeoutMs: Math.max(1, until - Date.now()) })
      const tree = wrote.stdout.trim()
      if (wrote.code !== 0 || !TREE.test(tree)) throw new Error(`snapshot failed (exit ${String(wrote.code)}): ${(wrote.stderr || added.stderr).trim().slice(0, 200)}`)
      return { tree, partial: added.code !== 0 }
    },
    git: call,
    async writtenSince(paths, ms) {
      const times = await Promise.all(paths.map(async (path) => {
        const info = await lstat(join(dir, path)).catch(() => undefined)
        return info === undefined ? 0 : Math.max(info.mtimeMs, info.ctimeMs)
      }))
      return paths.filter((_, at) => times[at]! > ms)
    },
    async keepModes(paths) {
      const before = await Promise.all(paths.map(async (path) => {
        const info = await lstat(join(dir, path)).catch(() => undefined)
        return info?.isFile() === true ? { path, mode: info.mode & 0o777 } : undefined
      }))
      return async () => {
        for (const file of before) {
          if (file === undefined) continue
          const target = join(dir, file.path)
          const info = await lstat(target).catch(() => undefined)
          // Git made the file anew: give back who may read it, keep whether it runs as recorded. A link is left alone.
          if (info?.isFile() !== true || await realpath(target) !== target) continue
          const mode = (file.mode & 0o666) | ((info.mode & 0o100) === 0 ? 0 : (file.mode & 0o111) || 0o100)
          if (mode !== (info.mode & 0o777)) await chmod(target, mode).catch(() => {})
        }
      }
    },
  }
}

/** The records of host chats, in a JSON file beside each repository. */
export function hostStore<T extends { turns: Record<string, { at: number }> }>(undoDir: string, cap: number = HOST_CAP) {
  /** The chats that have anything in the folder, by the safe name of their files. */
  const chats = async (): Promise<string[]> => [...new Set((await readdir(undoDir).catch(() => [])).map(name => name.replace(/\.(git|json|json\.part)$/, '')))]
  const usedAt = async (id: string): Promise<number> => Math.max(...await Promise.all(
    [hostRepository(undoDir, id), join(hostRepository(undoDir, id), 'agentry-index'), hostRecords(undoDir, id)].map(async path => (await stat(path).catch(() => undefined))?.mtimeMs ?? 0),
  ))
  return {
    async load(sessionId: string): Promise<T | undefined> {
      try {
        return JSON.parse(await readFile(hostRecords(undoDir, sessionId), 'utf8')) as T
      } catch {
        return undefined
      }
    },
    async save(sessionId: string, data: T): Promise<void> {
      await mkdir(undoDir, { recursive: true, mode: 0o700 })
      const file = hostRecords(undoDir, sessionId)
      await writeFile(`${file}.part`, JSON.stringify(data), { mode: 0o600 })
      await rename(`${file}.part`, file)
    },
    /**
     * Drops records older than `before`, and repositories with nothing left that nobody wrote to since. While the folder
     * is still over its cap, whole chats' copies go, the longest unused first.
     * @param take - removes one chat's copies by calling `remove`, unless the chat is in use.
     */
    async sweep(before: number, take: (id: string, remove: () => Promise<void>) => Promise<void> = (_id, remove) => remove()): Promise<void> {
      for (const id of await chats()) {
        const data = await this.load(id)
        const kept = Object.entries(data?.turns ?? {}).filter(([, record]) => record.at >= before)
        if (kept.length > 0) {
          if (kept.length !== Object.keys(data!.turns).length) await this.save(id, { ...data!, turns: Object.fromEntries(kept) })
          continue
        }
        if (await usedAt(id) >= before) continue
        await removeHostShadow(undoDir, id)
      }
      const sizes = await Promise.all((await chats()).map(async id => ({
        id,
        used: await usedAt(id),
        bytes: (await sizeOf(hostRepository(undoDir, id))).bytes + (await sizeOf(hostRecords(undoDir, id))).bytes,
      })))
      let total = sizes.reduce((sum, chat) => sum + chat.bytes, 0)
      for (const chat of sizes.sort((a, b) => a.used - b.used)) {
        if (total <= cap) break
        await take(chat.id, async () => {
          await removeHostShadow(undoDir, chat.id)
          total -= chat.bytes
        })
      }
    },
  }
}

/** Remove a chat's repository and records. */
export async function removeHostShadow(undoDir: string, sessionId: string): Promise<void> {
  await rm(hostRepository(undoDir, sessionId), { recursive: true, force: true, maxRetries: 3 })
  await rm(hostRecords(undoDir, sessionId), { force: true })
}
