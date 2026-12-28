/**
 * Where a chat's brain works when the chat has no sandbox: a locked room on this server, one per chat. The agent keeps
 * its own tools, but sees only system programs (read-only), the chat's folder and its own state; not the server's files,
 * its environment or its other processes. The network stays open, as for a chat's own shell. Linux only, with bubblewrap;
 * where the room cannot be made, such a chat needs a sandbox. The runner (`run.ts`) works in it as in a sandbox.
 */
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readlinkSync } from 'node:fs'
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { CodingToolId } from './adapter.ts'
import { ADAPTERS } from './adapter.ts'
import { CodingError, type SubprocessService } from './run.ts'

const exec = promisify(execFile)

const HOME = '/home/agent'
const TOOLS = '/opt/agentry/bin'
/** Read-only parts of `/etc` that programs need: names, certificates, DNS. */
const ETC = ['ssl', 'pki', 'ca-certificates', 'crypto-policies', 'resolv.conf', 'hosts', 'nsswitch.conf', 'ld.so.cache', 'ld.so.conf', 'ld.so.conf.d', 'alternatives', 'localtime', 'gitconfig']
/** The server's own settings that a program in the room needs; nothing else of its environment goes in. */
const PASSED = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'TZ']

export interface Room {
  /** Kept between messages: `home` is the agent's (its settings and sessions), `tmp` its /tmp; what is beside it the agent cannot reach. */
  state: string
  /** The chat's folder, at the same path inside. */
  workspace: string
  /** A folder it may read, at the same path inside: the files of the chat's project. */
  readable?: string | undefined
  /** Programs put on the PATH, by name. */
  programs: Readonly<Record<string, string>>
}

/** The arguments of `bwrap` before the command to run. */
export function roomArguments(room: Room, cwd: string): string[] {
  const args = ['--unshare-all', '--share-net', '--uid', '1000', '--gid', '1000', '--die-with-parent', '--new-session', '--ro-bind', '/usr', '/usr']
  for (const name of ['bin', 'sbin', 'lib', 'lib32', 'lib64']) {
    const path = `/${name}`
    if (!existsSync(path)) continue
    args.push(...(lstatSync(path).isSymbolicLink() ? ['--symlink', readlinkSync(path), path] : ['--ro-bind', path, path]))
  }
  args.push('--dir', '/etc')
  for (const name of ETC) args.push('--ro-bind-try', `/etc/${name}`, `/etc/${name}`)
  args.push('--ro-bind', join(room.state, 'passwd'), '/etc/passwd', '--ro-bind', join(room.state, 'group'), '/etc/group')
  args.push('--proc', '/proc', '--dev', '/dev', '--bind', join(room.state, 'tmp'), '/tmp', '--bind', join(room.state, 'home'), HOME, '--bind', room.workspace, room.workspace)
  if (room.readable !== undefined) args.push('--ro-bind-try', room.readable, room.readable)
  for (const [name, path] of Object.entries(room.programs)) args.push('--ro-bind', path, `${TOOLS}/${name}`)
  return [...args, '--chdir', cwd]
}

function roomEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  return {
    ...Object.fromEntries(PASSED.flatMap(name => source[name] === undefined ? [] : [[name, source[name]]])),
    HOME, USER: 'agent', SHELL: '/bin/bash', LANG: 'C.UTF-8', PATH: `${TOOLS}:${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin`, DISABLE_AUTOUPDATER: '1',
  }
}

/** Make the room's state folder ready. */
async function furnish(state: string): Promise<void> {
  for (const kept of ['home', 'tmp']) await mkdir(join(state, kept), { recursive: true, mode: 0o700 })
  await writeFile(join(state, 'passwd'), `agent:x:1000:1000::${HOME}:/bin/bash\n`)
  await writeFile(join(state, 'group'), 'agent:x:1000:\n')
}

/** Everything the runner starts, started inside the room. */
export function roomSubprocess(room: Room, source: NodeJS.ProcessEnv = process.env): SubprocessService {
  return {
    spawn(spec) {
      const stdio = spec.stdio as { stdin?: string } | undefined
      // The environment goes to bwrap itself, not on its command line, which other users of the machine can read.
      const child = spawn('bwrap', [...roomArguments(room, spec.cwd), ...spec.argv], {
        env: { ...roomEnvironment(source), ...spec.env }, stdio: [stdio?.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      })
      const done = new Promise<{ exitCode: number | null }>((settle) => {
        child.once('error', () => { settle({ exitCode: null }) })
        child.once('exit', (code) => { settle({ exitCode: code }) })
      })
      // Its first process ends the whole room: nothing it started stays.
      const terminate = (): void => { child.kill('SIGKILL') }
      if (spec.signal?.aborted === true) terminate()
      spec.signal?.addEventListener('abort', terminate, { once: true })
      void done.then(() => { spec.signal?.removeEventListener('abort', terminate) })
      return { stdin: child.stdin ?? undefined, stdout: child.stdout, stderr: child.stderr, done, terminate, waitForExit: () => done }
    },
  }
}

/** Lets a number of runs go on at the same time; the others wait their turn. */
export class Turns {
  #free: number
  readonly #waiting: Array<() => void> = []
  constructor(size: number) { this.#free = size }

  /** @returns gives the turn back. @throws the signal's reason when it is aborted first. */
  async take(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted()
    if (this.#free > 0) this.#free -= 1
    else {
      await new Promise<void>((settle, fail) => {
        const stop = (): void => { this.#waiting.splice(this.#waiting.indexOf(go), 1); fail(signal.reason as Error) }
        const go = (): void => { signal.removeEventListener('abort', stop); settle() }
        this.#waiting.push(go)
        signal.addEventListener('abort', stop, { once: true })
      })
    }
    let given = false
    return () => {
      if (given) return
      given = true
      const next = this.#waiting.shift()
      if (next === undefined) this.#free += 1
      else next()
    }
  }
}

/** The folder of a chat's room under the workspaces root; removed with the chat. */
export const roomState = (workspacesRoot: string, chat: string): string => join(resolve(workspacesRoot), '.brains', 'rooms', chat)

/** Whether an agent's program is on this server; `error` is why the last download failed. */
export interface ServerProgram {
  state: 'absent' | 'installing' | 'installed'
  error?: string
  /** The version that is installed. */
  version?: string
  /** The newest version, only when it is newer than the installed one: `install` brings it there. */
  latest?: string
  /** A newer version is being downloaded; runs use the installed one meanwhile. */
  updating?: true
}

const VERSION = /^\d+\.\d+\.\d+$/u
const LATEST_KEPT_MS = 60 * 60_000
const LATEST_RETRY_MS = 5 * 60_000

/** Whether version `a` is newer than `b` (both `x.y.z`). */
export function isNewer(a: string, b: string): boolean {
  const [x, y] = [a, b].map(version => version.split('.').map(Number))
  for (let i = 0; i < 3; i += 1) if (x![i] !== y![i]) return x![i]! > y![i]!
  return false
}

export interface RoomsOptions {
  workspacesRoot: string
  /** Runs at the same time, each a program of its own (`AGENTRY_BRAINS_AT_ONCE`). */
  atOnce?: number | undefined
  /** Puts the agent's package into a folder; default npm. */
  download?: (spec: string, dir: string) => Promise<void>
  /** The newest version of a package; default the npm registry. */
  latest?: (npmPackage: string) => Promise<string | undefined>
}

/** The rooms of this server and the programs in them. */
export class Rooms {
  readonly #root: string
  readonly #workspaces: string
  readonly #download: (spec: string, dir: string) => Promise<void>
  readonly #askLatest: (npmPackage: string) => Promise<string | undefined>
  readonly #latest = new Map<string, { at: number; version: Promise<string | undefined> }>()
  readonly #turns: Turns
  readonly #getting = new Map<string, Promise<string>>()
  readonly #failed = new Map<string, string>()
  /** Asked to install, while the newest version is looked up. */
  readonly #beginning = new Set<string>()
  #works: Promise<boolean> | undefined

  constructor(options: RoomsOptions) {
    this.#workspaces = options.workspacesRoot
    this.#root = join(resolve(options.workspacesRoot), '.brains')
    this.#download = options.download ?? npmDownload
    this.#askLatest = options.latest ?? npmLatest
    this.#turns = new Turns(options.atOnce ?? 4)
  }

  /** Whether this server can make a room (looked at once). */
  works(): Promise<boolean> {
    return this.#works ??= (async () => {
      if (process.platform !== 'linux') return false
      const state = join(this.#root, 'rooms', '.try')
      try {
        await furnish(state)
        await exec('bwrap', [...roomArguments({ state, workspace: state, programs: {} }, state), 'true'], { timeout: 10_000, env: roomEnvironment(process.env) })
        return true
      } catch {
        return false
      } finally {
        await rm(state, { recursive: true, force: true }).catch(() => undefined)
      }
    })()
  }

  /** The agent's program on this server: never downloaded before the person asked for it (`install`). An older version counts, the next use replaces it. */
  async state(tool: CodingToolId): Promise<ServerProgram> {
    const isGetting = this.#beginning.has(tool) || [...this.#getting.keys()].some(dir => dirname(dir) === join(this.#root, tool))
    const error = this.#failed.get(tool)
    const version = this.#installed(tool)
    if (version !== undefined) {
      const latest = await this.#newest(tool)
      return { state: 'installed', version, ...(latest !== undefined && isNewer(latest, version) ? { latest } : {}), ...(isGetting ? { updating: true as const } : {}), ...(error === undefined ? {} : { error }) }
    }
    if (this.has(tool)) return { state: 'installed' }
    if (isGetting) return { state: 'installing' }
    return error === undefined ? { state: 'absent' } : { state: 'absent', error }
  }

  has(tool: CodingToolId): boolean {
    try {
      return readdirSync(join(this.#root, tool)).some(name => !name.startsWith('.'))
    } catch {
      return false
    }
  }

  /** The newest version that is here; a folder of another name is none. */
  #installed(tool: CodingToolId): string | undefined {
    try {
      return readdirSync(join(this.#root, tool)).filter(name => VERSION.test(name)).sort((a, b) => (isNewer(a, b) ? -1 : 1))[0]
    } catch {
      return undefined
    }
  }

  /** The newest version there is, asked once an hour; none where the operator chose one (`AGENTRY_CLAUDE_CODE_VERSION`). */
  #newest(tool: CodingToolId): Promise<string | undefined> {
    const adapter = ADAPTERS.get(tool)
    if (adapter === undefined || adapter.isPinned === true) return Promise.resolve(undefined)
    const known = this.#latest.get(tool)
    if (known !== undefined && Date.now() < known.at) return known.version
    const entry = { at: Date.now() + LATEST_KEPT_MS, version: this.#askLatest(adapter.npmPackage).then(version => version !== undefined && VERSION.test(version) ? version : undefined, () => undefined) }
    this.#latest.set(tool, entry)
    void entry.version.then((version) => { if (version === undefined) entry.at = Date.now() + LATEST_RETRY_MS })
    return entry.version
  }

  /** The version runs use: the operator's, else the newer of the one that is here (it may have been updated) and the one this build was tried with. */
  #wanted(tool: CodingToolId): string {
    const { version, isPinned } = ADAPTERS.get(tool)!
    const here = isPinned === true ? undefined : this.#installed(tool)
    return here !== undefined && VERSION.test(version) && isNewer(here, version) ? here : version
  }

  /** Begins the download of the newest version and does not wait for it; `state` says how it went. */
  install(tool: CodingToolId): void {
    this.#failed.delete(tool)
    this.#beginning.add(tool)
    void this.#newest(tool).then(latest => this.program(tool, latest)).finally(() => { this.#beginning.delete(tool) }).catch((error: unknown) => { this.#failed.set(tool, error instanceof Error ? error.message : 'It could not be downloaded.') })
  }

  /** A run that still has the program open keeps it. */
  async remove(tool: CodingToolId): Promise<void> {
    this.#failed.delete(tool)
    await rm(join(this.#root, tool), { recursive: true, force: true })
  }

  /**
   * The agent's program, downloaded once for this server, in the version runs use or in `newer` when that is newer.
   * @throws CodingError with the reason.
   */
  program(tool: CodingToolId, newer?: string): Promise<string> {
    const adapter = ADAPTERS.get(tool)
    if (adapter === undefined || tool !== 'claude-code') return Promise.reject(new CodingError(`${adapter?.name ?? tool} needs a sandbox. Start a new chat with one.`))
    const home = join(this.#root, tool)
    const wanted = this.#wanted(tool)
    const version = newer !== undefined && VERSION.test(wanted) && isNewer(newer, wanted) ? newer : wanted
    const dir = join(home, version)
    const file = join(dir, 'node_modules', '@anthropic-ai', `claude-code-linux-${process.arch}`, 'claude')
    if (existsSync(file)) return Promise.resolve(file)
    const running = this.#getting.get(dir)
    if (running !== undefined) return running
    const getting = (async () => {
      const part = join(home, `.${randomUUID()}`)
      try {
        await mkdir(part, { recursive: true })
        await this.#download(`${adapter.npmPackage}@${version}`, part)
        if (!existsSync(join(part, relative(dir, file)))) throw new Error('its program for this server is not in the package')
        await rename(part, dir)
        // An older version is not needed any more; a run that still has it open keeps it.
        for (const name of await readdir(home)) if (name !== version && !name.startsWith('.')) await rm(join(home, name), { recursive: true, force: true })
        return file
      } catch (error: unknown) {
        await rm(part, { recursive: true, force: true }).catch(() => undefined)
        throw new CodingError(`${adapter.name} could not be downloaded to the server: ${(error instanceof Error ? error.message : 'error').trim().split('\n').slice(-2).join(' ').slice(0, 300)}`)
      }
    })().finally(() => { this.#getting.delete(dir) })
    this.#getting.set(dir, getting)
    return getting
  }

  /**
   * Do `work` with the room of a chat, when it is this run's turn.
   * @throws CodingError when the program cannot be had.
   */
  async enter<T>(chat: string, tool: CodingToolId, workspace: string, signal: AbortSignal, readable: string | undefined, work: (subprocess: SubprocessService) => Promise<T>): Promise<T> {
    const done = await this.#turns.take(signal)
    try {
      if (!this.has(tool)) throw new CodingError(`${ADAPTERS.get(tool)?.name ?? tool} is not installed on this server. Install it under Plugins, then Connect agents.`)
      const state = roomState(this.#workspaces, chat)
      const [program] = await Promise.all([this.program(tool), furnish(state)])
      return await work(roomSubprocess({ state, workspace, readable, programs: { [ADAPTERS.get(tool)!.command]: program, node: process.execPath } }))
    } finally {
      done()
    }
  }
}

async function npmLatest(npmPackage: string): Promise<string | undefined> {
  const res = await fetch(`https://registry.npmjs.org/${npmPackage.replace('/', '%2f')}/latest`, { signal: AbortSignal.timeout(3000) })
  return res.ok ? (await res.json() as { version?: string }).version : undefined
}

async function npmDownload(spec: string, dir: string): Promise<void> {
  const beside = join(dirname(process.execPath), 'npm')
  // The package's own scripts are not run: they only move the program to another place.
  await exec(existsSync(beside) ? beside : 'npm', ['install', '--prefix', dir, '--no-audit', '--no-fund', '--no-save', '--ignore-scripts', '--omit=dev', '--loglevel=error', spec], {
    timeout: 10 * 60_000, maxBuffer: 4 * 1024 * 1024, cwd: dir,
    env: { ...Object.fromEntries(PASSED.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]])), PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`, HOME: dir, npm_config_cache: join(dir, '.npm') },
  })
  await rm(join(dir, '.npm'), { recursive: true, force: true })
}
