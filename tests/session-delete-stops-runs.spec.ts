/**
 * Deleting a chat, a bot chat or an environment stops the coding run in it. DSH keeps an accepted external run
 * independent of its parent (only `interrupt` and `drainDescendants` end it), so the delete paths must call one.
 * The run is the real provider over a real shell; the subagent service stands in for DSH's manager the way
 * `drainDescendants` behaves for an external run: abort it, call `run.dispose()`, wait for its result.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SubagentRun } from '@deepseek-ai/dsh-subagent'
import { setCodingHost } from '../src/coding/host.ts'
import { codingProvider, release, reserve, type SubprocessService } from '../src/coding/run.ts'
import { EnvironmentRoutes } from '../src/gateway/environments.ts'
import { SessionRoutes } from '../src/gateway/sessions.ts'
import type { ExternalRun } from '../src/coding/runs.ts'
import { hostWith } from './support/coding-host.ts'
import { localSubprocess } from './support/local-subprocess.ts'

const CLI = `
const fs = require('fs')
fs.appendFileSync(process.env.FAKE_OUT, process.pid + '\\n')
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }) + '\\n')
setInterval(() => undefined, 1000)
`

let dir: string
let work: string
let recorded: ExternalRun[]
let dead: boolean
let order: string[]

/** The subprocess service of a sandbox preset that was evicted: `spawn` then throws at once. */
const service: SubprocessService = { spawn: spec => { if (dead) throw new Error('the subprocess service was disposed'); return localSubprocess.spawn(spec) } }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'delete-runs-'))
  work = join(dir, 'work')
  mkdirSync(work)
  const script = join(dir, 'claude')
  writeFileSync(script, `#!${process.execPath}\n${CLI}`)
  chmodSync(script, 0o755)
  process.env['AGENTRY_CLAUDE_CODE_COMMAND'] = script
  process.env['FAKE_OUT'] = join(dir, 'out')
  recorded = []
  dead = false
  order = []
  setCodingHost(hostWith({ credential: async () => 'tok', record: async (_o, run) => { recorded.push(structuredClone(run)) } }))
})
afterEach(() => {
  setCodingHost(undefined)
  release('sbx_1')
  delete process.env['AGENTRY_CLAUDE_CODE_COMMAND']
  delete process.env['FAKE_OUT']
})

async function startRun(): Promise<SubagentRun> {
  reserve('sbx_1', { tool: 'claude-code' })
  const provider = codingProvider({ name: 'coding-sbx_1', owner: 'o1', sandboxId: 'sbx_1', subprocess: service, logger: { warn: vi.fn() } })
  const run = await provider.start!({ cwd: work, signal: new AbortController().signal, prompt: [{ type: 'text', text: 'long' }], parent: { session: { id: 'sess_a' } } } as never)
  await vi.waitFor(() => { expect(readFileSync(join(dir, 'out'), 'utf8').trim()).not.toBe('') })
  return run
}

/** DSH's manager for one external child: `drainDescendants` aborts it, disposes the run, waits for the result. */
function manager(run: SubagentRun) {
  return {
    drainDescendants: vi.fn(async () => { order.push('drain'); await run.dispose(); await run.result.catch(() => undefined) }),
  }
}

function sessionRoutes(subagents: unknown, extra: Record<string, unknown> = {}): SessionRoutes {
  const agent = { cancel: vi.fn(), id: 'sess_a' }
  const host = {
    ctx: { agents: { get: () => agent }, get: (name: string) => name === 'subagents' ? subagents : undefined, logger: { warn: vi.fn() } },
    setups: new Map(), setupFailures: new Map(), connectWatcher: { stop: vi.fn() }, browserRecorder: { forget: vi.fn() }, changes: { forget: vi.fn(), abandon: vi.fn() },
    approvals: { cancelAll: vi.fn() }, pendingBySession: new Map(),
    handles: new Map([['sess_a', { dispose: vi.fn(async () => { order.push('dispose') }) }]]),
    ...extra,
  }
  return new SessionRoutes(host as never)
}

describe('deleting a chat', () => {
  it('stops its coding run before the agent is disposed, and the sandbox is free after, even when its service is gone', async () => {
    const run = await startRun()
    const pid = Number(readFileSync(join(dir, 'out'), 'utf8').trim())
    const routes = sessionRoutes(manager(run))
    dead = true
    await routes.stopLiveAgent('sess_a')
    expect(order).toEqual(['drain', 'dispose'])
    expect(() => process.kill(pid, 0)).toThrow()
    expect(recorded.at(-1)).toMatchObject({ status: 'cancelled' })
    expect(() => reserve('sbx_1', { tool: 'codex' })).not.toThrow()
  })

  it('a chat discarded with its environments (a bot chat) stops the run before the environments are removed', async () => {
    const run = await startRun()
    const routes = sessionRoutes(manager(run), {
      deleteEnvironmentsForSession: vi.fn(async () => { order.push('environments') }),
      store: { files: { deleteForSession: async () => undefined }, learningData: { deleteSession: async () => undefined }, sessions: { delete: async () => undefined } },
      keptFiles: { remove: async () => undefined },
      sessionRegistry: { delete: () => undefined }, projectContext: { forget: () => undefined }, statusWrites: new Map(), vault: { clearTemp: () => undefined },
      deliverablesCache: new Map(), appsCache: new Map(), ops: { files: { forget: () => { order.push('files') } } },
    })
    await routes.discardSession('alice' as never, 'sess_a')
    expect(order.slice(0, 2)).toEqual(['drain', 'dispose'])
    expect(order.indexOf('environments')).toBeGreaterThan(order.indexOf('drain'))
    // Its files go last, when nothing writes to them.
    expect(order.at(-1)).toBe('files')
    expect(recorded.at(-1)).toMatchObject({ status: 'cancelled' })
  })

  it('a service that cannot drain does not stop the delete', async () => {
    const routes = sessionRoutes({ drainDescendants: async () => { throw new Error('boom') } })
    await expect(routes.stopLiveAgent('sess_a')).resolves.toBeUndefined()
    expect(order).toEqual(['dispose'])
  })
})

describe('deleting an environment', () => {
  it('stops the run in its sandbox before the sandbox service goes', async () => {
    const run = await startRun()
    const evict = vi.fn(async () => { order.push('evict'); dead = true })
    const routes = new EnvironmentRoutes({
      terminals: { closeEnvironment: vi.fn() }, hostTerminals: { closeEnvironment: vi.fn() }, browserLive: { closeEnvironment: vi.fn() }, browserProbes: new Map(),
      sandboxes: new Map([['sandbox', { destroy: vi.fn(async () => { order.push('destroy') }) }]]),
      sandboxPresets: { evict },
      ctx: { logger: { warn: vi.fn() } },
    } as never)
    await routes.destroyEnvironment({ id: 'env_1', provider: 'sandbox', provider_metadata: { sandbox_id: 'sbx_1' } } as never)
    expect(order).toEqual(['evict', 'destroy'])
    expect(recorded.at(-1)).toMatchObject({ status: 'cancelled' })
    expect(() => reserve('sbx_1', { tool: 'codex' })).not.toThrow()
    void run
  })
})
