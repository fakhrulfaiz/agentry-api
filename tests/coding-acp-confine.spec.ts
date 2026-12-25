/** An ACP agent on This computer is confined to the chat's folder by DSH's local sandbox (the agent itself cannot be told not to write). */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { afterAll, describe, expect, it } from 'vitest'
import { acpStateDirs, confineAcp } from '../src/coding/acp-confine.ts'
import type { AcpAgent } from '../src/coding/acp-agents.ts'
import { runAcpOnHost } from '../src/coding/host-target.ts'
import type { CodingStep } from '../src/coding/runs.ts'

const FAKE = fileURLToPath(new URL('./fixtures/acp/fake-agent.mjs', import.meta.url))
const agent: AcpAgent = { id: 'fake-confined', name: 'Fake', command: process.execPath, args: [FAKE, 'write'] }
const source = { PATH: process.env['PATH'], AGENTRY_HOST_PATH: process.env['PATH'], AGENTRY_HOST_HOME: process.env['HOME'] }

/** The real DSH provider; whether it can confine here is what its own probe says. */
async function realSandbox(): Promise<{ confine: LocalSandboxProvider['confine'] } | undefined> {
  if (process.platform !== 'linux' && process.platform !== 'darwin') return undefined
  const ctx = new Context()
  await ctx.plugin(LocalSandboxProvider as never, {} as never)
  const sandbox = (ctx as unknown as { get(name: string): LocalSandboxProvider | undefined }).get('sandbox')
  if (sandbox === undefined) return undefined
  try {
    const wrapped = await sandbox.confine(['true'], { mode: 'workspace-write', workspaceRoot: tmpdir() })
    execFileSync(wrapped.argv[0]!, wrapped.argv.slice(1), { stdio: 'ignore' })
    return sandbox
  } catch { return undefined }
}

const sandbox = await realSandbox()
// Under the home folder: bubblewrap gives the sandbox its own empty /tmp, where a write "outside" would succeed but vanish.
const root = mkdtempSync(join(homedir(), '.acp-confine-test-'))
afterAll(() => { rmSync(root, { recursive: true, force: true }) })

describe('ACP agent write confinement', () => {
  it('refuses with tier_unavailable when there is no sandbox, and runs nothing', async () => {
    await expect(confineAcp(undefined, 'opencode', '/bin/true', [], root)).rejects.toThrow(/^tier_unavailable:/u)
    const refusing = { confine: async () => { throw new Error('no runner') } }
    await expect(confineAcp(refusing, 'opencode', '/bin/true', [], root)).rejects.toThrow(/^tier_unavailable: .*no runner/u)
  })

  it('lists only real state folders of the agent, creating the ones OpenCode needs', () => {
    const home = mkdtempSync(join(root, 'home-'))
    mkdirSync(join(home, 'real'))
    symlinkSync(join(home, 'real'), join(home, '.gemini'))
    expect(acpStateDirs('gemini', home)).toEqual([])
    const dirs = acpStateDirs('opencode', home)
    expect(dirs.map(dir => dir.slice(realpathSync(home).length))).toEqual(expect.arrayContaining(['/.local/share/opencode', '/.config/opencode']))
  })

  it.skipIf(sandbox === undefined)('denies a write one level above the folder and allows one inside', async () => {
    const parent = mkdtempSync(join(root, 'parent-'))
    const folder = join(parent, 'chat')
    mkdirSync(folder)
    const steps: CodingStep[] = []
    const result = await runAcpOnHost({
      agent, path: process.execPath, runId: 'r1', task: 'write', cwd: folder, workspace: folder, platform: process.platform, source,
      signal: new AbortController().signal, sink: { step: (step) => { steps.push(step) }, session: () => undefined }, confine: sandbox as never,
    })
    expect(result.outcome.answer).toMatch(/outside=denied\(/u)
    expect(result.outcome.answer).toContain('inside=written')
    expect(existsSync(join(parent, 'outside.txt'))).toBe(false)
    expect(existsSync(join(folder, 'inside.txt'))).toBe(true)
  })
})
