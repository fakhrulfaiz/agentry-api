/** What agents on the person's machine may not read, and the fences that keep it: shells, file tools, Claude Code and Codex. */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { claudeFence, codexFence, fenceState, rulePath } from '../src/coding/host-fence.ts'
import { PrivateFileSystem, walksInto } from '../src/local/private-fs.ts'
import { isUnder, privateCandidates, privatePaths } from '../src/local/private-paths.ts'
import { PrivateSandboxProvider, bwrapHides, hideIn } from '../src/local/private-sandbox.ts'
import { MemorySessionDataService } from './support/live-session.ts'

// Under the home folder: bubblewrap gives a sandbox its own empty /tmp.
const root = realpathSync(mkdtempSync(join(homedir(), '.private-paths-test-')))
afterAll(() => { rmSync(root, { recursive: true, force: true }) })

/** A machine: a home with keys, and the desktop app's folder with a chat's folder in it. */
function machine() {
  const home = mkdtempSync(join(root, 'home-'))
  const app = join(home, 'app')
  const chat = join(app, 'workspaces', 'chat')
  for (const dir of [join(home, '.ssh'), join(home, '.claude'), join(app, 'data'), chat, join(app, 'dsh', 'sessions')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(home, '.ssh', 'id'), 'PRIVATE')
  writeFileSync(join(home, '.claude', '.credentials.json'), 'SIGNIN')
  writeFileSync(join(home, '.npmrc'), 'npm')
  writeFileSync(join(app, 'data', 'local-key'), 'agk_x')
  writeFileSync(join(app, 'dsh', '.credentials.yaml'), 'key: x')
  writeFileSync(join(chat, 'a.txt'), 'hello\n')
  return { home, app, chat, source: { AGENTRY_HOST_HOME: home, AGENTRY_APP_DATA_DIR: app, DSH_HOME: join(app, 'dsh') } }
}

let here: ReturnType<typeof machine>
beforeEach(() => {
  here = machine()
  for (const [name, value] of Object.entries(here.source)) vi.stubEnv(name, value)
  vi.stubEnv('AGENTRY_DATABASE_FILE', '')
  vi.stubEnv('AGENTRY_PRIVATE_PATHS', '')
})
afterEach(() => { vi.unstubAllEnvs() })

describe('the list', () => {
  it('holds keys, sign-ins and Agentry\'s own data, and leaves the chats\' folders and npm alone', () => {
    const paths = privatePaths().map(entry => entry.path)
    expect(paths).toEqual(expect.arrayContaining([join(here.home, '.ssh'), join(here.home, '.claude/.credentials.json'), join(here.app, 'data'), join(here.app, 'dsh/.credentials.yaml'), join(here.app, 'dsh/sessions')]))
    expect(paths.some(path => isUnder(here.chat, path) || isUnder(join(here.home, '.npmrc'), path))).toBe(false)
  })

  it('follows links, takes the operator\'s own paths, and keeps an agent\'s own sign-in readable for that agent', () => {
    const elsewhere = join(here.home, 'keys')
    mkdirSync(elsewhere)
    symlinkSync(elsewhere, join(here.home, '.gnupg'))
    vi.stubEnv('AGENTRY_PRIVATE_PATHS', `${join(here.home, '.npmrc')}:relative`)
    const paths = privatePaths({ signIns: false }).map(entry => entry.path)
    expect(paths).toEqual(expect.arrayContaining([elsewhere, join(here.home, '.npmrc')]))
    expect(paths).not.toContain(join(here.home, '.claude/.credentials.json'))
    expect(privatePaths({ readable: [here.app] }).some(entry => isUnder(entry.path, here.app))).toBe(false)
  })

  it('covers the database wherever it is, and Windows folders', () => {
    expect(privateCandidates({ AGENTRY_HOST_HOME: '/h', AGENTRY_DATABASE_FILE: '/srv/a.db' }, 'linux').paths).toEqual(expect.arrayContaining(['/h/.dsh/.credentials.yaml', '/srv/a.db', '/srv/a.db-wal', '/srv/local-key']))
    const win = privateCandidates({ AGENTRY_HOST_HOME: 'C:\\Users\\u', AGENTRY_APP_DATA_DIR: 'C:\\Users\\u\\AppData\\Roaming\\Agentry' }, 'win32').paths
    expect(win).toEqual(expect.arrayContaining(['C:\\Users\\u\\.ssh', 'C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\User Data', 'C:\\Users\\u\\AppData\\Roaming\\Agentry\\data']))
    expect(isUnder('c:\\users\\U\\.SSH\\id', 'C:\\Users\\u\\.ssh', 'win32')).toBe(true)
    expect(isUnder('/h/.ssh-old', '/h/.ssh', 'linux')).toBe(false)
  })
})

describe('commands', () => {
  it('leaves a chat\'s folder usable when it lies inside a hidden one, and an argv it cannot change as it is', () => {
    expect(bwrapHides([{ path: '/h/.ssh', directory: true }, { path: '/h/k', directory: false }], ['/h/.ssh/work'], true))
      .toEqual(['--perms', '0111', '--tmpfs', '/h/.ssh', '--bind', '/h/.ssh/work', '/h/.ssh/work', '--ro-bind', '/dev/null', '/h/k'])
    expect(bwrapHides([{ path: '/h/.ssh', directory: true }], ['/w'], false)).toEqual(['--tmpfs', '/h/.ssh'])
    const landlock = ['node', 'landlock.js', '--rw', '/w', '--', 'true']
    expect(hideIn(landlock, [{ path: '/h/.ssh', directory: true }], ['/w'])).toEqual(landlock)
    const mac = hideIn(['/usr/bin/sandbox-exec', '-p', '(version 1)\n(allow default)', '--', 'true'], [{ path: '/h/.ssh', directory: true }], ['/w'])
    expect(mac[2]).toBe('(version 1)\n(allow default) (deny file-read* file-write* (subpath "/h/.ssh"))')
    expect(mac.slice(3)).toEqual(['--', 'true'])
  })

  const bwrap = process.platform === 'linux' && spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-pid', 'true']).status === 0
  it.skipIf(!bwrap)('a real shell cannot read the keys and still works in its folder', async () => {
    const ctx = new Context()
    await ctx.plugin(PrivateSandboxProvider as never, {} as never)
    const sandbox = (ctx as unknown as { get(name: string): PrivateSandboxProvider }).get('sandbox')
    const sh = async (script: string, own = false): Promise<string> => {
      const { argv } = await sandbox.confine(['bash', '-c', script], { mode: 'workspace-write', workspaceRoot: here.chat, ...(own ? { ownProgram: true } : {}) })
      return execFileSync(argv[0]!, argv.slice(1), { encoding: 'utf8' }).trim()
    }
    const cat = (path: string): string => `cat ${path} 2>/dev/null || echo refused`
    expect(await sh(cat(join(here.home, '.ssh/id')))).toBe('refused')
    expect(await sh(cat(join(here.app, 'data/local-key')))).toBe('refused')
    expect(await sh(cat(join(here.app, 'dsh/.credentials.yaml')))).toBe('refused')
    expect(await sh(cat(join(here.home, '.npmrc')))).toBe('npm')
    expect(await sh(`cat ${here.chat}/a.txt; echo hi > ${here.chat}/b.txt; cat ${here.chat}/b.txt`)).toBe('hello\nhi')
    expect(await sh(cat(join(here.home, '.claude/.credentials.json')))).toBe('refused')
    expect(await sh(cat(join(here.home, '.claude/.credentials.json')), true)).toBe('SIGNIN')
    await ctx.fiber.dispose()
  })
})

describe('file tools', () => {
  async function files() {
    const ctx = new Context()
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: here.chat })
    await ctx.plugin(PrivateFileSystem as never, { cwd: here.chat } as never)
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const fs = (ctx as unknown as { get(name: string): PrivateFileSystem }).get('fs')
    const run = (exec: unknown): Promise<unknown> => (ctx as unknown as { waterfall(event: string, ...args: unknown[]): Promise<unknown> }).waterfall('tools/pre-execute', exec, async () => 'ran')
    return { fs, run }
  }

  it('read the chat\'s files and refuse the keys, also through a link', async () => {
    const { fs } = await files()
    const read = async (path: string): Promise<string> => fs.readText(await fs.resolve(path))
    symlinkSync(join(here.home, '.ssh/id'), join(here.chat, 'link'))
    await expect(read(join(here.chat, 'a.txt'))).resolves.toBe('hello\n')
    for (const path of [join(here.home, '.ssh/id'), join(here.chat, 'link'), join(here.app, 'data/local-key')]) await expect(read(path)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    await expect(fs.listDir(await fs.resolve(join(here.home, '.ssh')))).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
  })

  it('knows which searches from above would read a private file', () => {
    expect(walksInto('/h', '/h/app/data')).toBe(true)
    expect(walksInto('/h', '/h/.ssh')).toBe(false)
    expect(walksInto('/h/p', '/h/p/.env', '*.ts')).toBe(false)
    for (const include of ['.env', '*.env', '.e*', '*', '**', '{.env,a}', '.[e]nv']) expect(walksInto('/h/p', '/h/p/.env', include), include).toBe(true)
    expect(walksInto('/h', '/h/.config/app/data', '**/*.ts')).toBe(false)
    expect(walksInto('/h/p', '/h/q', '*')).toBe(false)
  })

  it('a search that starts in a private folder is refused, any other goes on', async () => {
    const { run } = await files()
    await expect(run({ name: 'grep', arguments: { pattern: 'x', path: join(here.home, '.ssh') } })).resolves.toMatchObject({ kind: 'deny' })
    await expect(run({ name: 'grep', arguments: { pattern: 'x', path: here.app } })).resolves.toMatchObject({ kind: 'deny' })
    await expect(run({ name: 'glob', arguments: { pattern: '*', path: here.app } })).resolves.toBe('ran')
    await expect(run({ name: 'grep', arguments: { pattern: 'x', path: here.chat } })).resolves.toBe('ran')
    await expect(run({ name: 'read', arguments: { path: join(here.home, '.ssh') } })).resolves.toBe('ran')
  })
})

describe('Claude Code and Codex on this computer', () => {
  const hidden = [{ path: '/h/.ssh', directory: true }, { path: '/h/k "x"', directory: false }]
  it('Claude Code gets its sandbox (not on Windows) and rules that refuse the paths', () => {
    expect(claudeFence(hidden, 'linux').settings).toEqual({ sandbox: { enabled: true }, permissions: { deny: ['Read(//h/.ssh)', 'Read(//h/.ssh/**)', 'Read(//h/k "x")'] } })
    expect(claudeFence(hidden, 'win32').settings).not.toHaveProperty('sandbox')
    expect(rulePath('C:\\Users\\u\\.ssh', 'win32')).toBe('//c/Users/u/.ssh')
  })

  it('Codex gets a profile, unless it is too old, on Windows or set up the older way by the person', () => {
    expect(codexFence(hidden, 'linux', 'codex-cli 0.167.0', [''])?.codex).toEqual(['-c', 'default_permissions="agentry"', '-c', 'permissions.agentry.extends=":workspace"', '-c', 'permissions.agentry.filesystem={"/h/.ssh"="deny","/h/k \\"x\\""="deny"}'])
    expect(codexFence(hidden, 'linux', 'codex-cli 1.2.0', [])).toBeDefined()
    for (const [version, settings] of [['codex-cli 0.137.9', ''], ['', ''], ['codex-cli 0.167.0', 'sandbox_mode = "read-only"'], ['codex-cli 0.167.0', '[sandbox_workspace_write]\nnetwork_access = true']] as const) expect(codexFence(hidden, 'linux', version, [settings])).toBeUndefined()
    expect(codexFence(hidden, 'win32', 'codex-cli 0.167.0', [])).toBeUndefined()
  })

  it('says what is missing for the fence of commands', async () => {
    const state = (have: string[], works = true) => fenceState({ platform: 'linux', find: name => have.includes(name) ? `/usr/bin/${name}` : undefined, works: async () => works })
    await expect(state(['bwrap'])).resolves.toEqual({ on: false, needs: ['socat'] })
    await expect(state([])).resolves.toEqual({ on: false, needs: ['bubblewrap', 'socat'] })
    await expect(state(['bwrap', 'socat'])).resolves.toEqual({ on: true })
    await expect(state(['bwrap', 'socat'], false)).resolves.toEqual({ on: false, blocked: true })
  })
})
