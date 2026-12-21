import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { DirectError, startDirect, stopDirect, untilDirectEnds, type DirectDeps } from '../src/coding/direct.ts'
import { setCodingHost } from '../src/coding/host.ts'
import type { HostSpawn, HostTool } from '../src/coding/host-target.ts'
import type { ExternalRun } from '../src/coding/runs.ts'
import { hostWith } from './support/coding-host.ts'

const owner = ownerId('local')
afterEach(() => { setCodingHost(undefined) })

interface Seen { cwd: string; args: readonly string[] }

/** A fake `claude` that answers once its input ends. */
function fakeSpawn(seen: Seen[]): HostSpawn {
  return (_path, args, options) => {
    seen.push({ cwd: options.cwd, args })
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill(): void; pid: number }
    Object.assign(child, { stdin, stdout, stderr, pid: 4242, kill: () => { child.emit('exit', null) } })
    stdin.on('end', () => {
      stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'All done' })}\n`)
      stdout.end()
      stderr.end()
      setTimeout(() => child.emit('exit', 0), 5)
    })
    stdin.resume()
    return child as never
  }
}

function setup(over: { tools?: HostTool[]; workspace?: string | undefined; sandbox?: string } = {}) {
  const runs = new Map<string, ExternalRun>()
  setCodingHost(hostWith({
    tools: ['claude-code'],
    record: async (_o, run) => { runs.set(run.id, run) },
    findRun: async (_o, _root, id) => runs.get(id),
  }))
  const seen: Seen[] = []
  const deps: DirectDeps = {
    ctx: { get: () => undefined } as unknown as Context,
    store: () => ({
      sessions: { get: async () => ({ id: 'sess_a' }) },
      externalRuns: { list: async () => [...runs.values()] },
    }) as never,
    ensureLive: async () => { throw new Error('a host run needs no live chat') },
    liveAgent: () => undefined,
    sandboxIdOf: async () => over.sandbox,
    host: {
      chatOf: async () => over.workspace === undefined ? undefined : { workspace: over.workspace },
      tools: async () => over.tools ?? [{ tool: 'claude-code', name: 'Claude Code', path: '/usr/bin/claude', signedIn: true }],
      spawn: fakeSpawn(seen),
      source: { PATH: '/usr/bin' },
    },
  }
  const input = { owner, sessionId: 'sess_a', to: 'claude-code' as const, task: 'fix it', newSession: false }
  return { deps, input, runs, seen }
}

describe('a direct coding send on a chat on This computer', () => {
  it('runs the tool in the chat\'s folder, stored for the model to hear later', async () => {
    const { deps, input, runs, seen } = setup({ workspace: '/home/u/proj' })
    const run = await startDirect(deps, input)
    expect(run).toMatchObject({ provider: 'claude-code', status: 'running', unreported: true, direct: true })
    await untilDirectEnds(run.id)
    expect(seen[0]!.cwd).toBe('/home/u/proj')
    expect(seen[0]!.args).not.toContain('bypassPermissions')
    expect(runs.get(run.id)).toMatchObject({ status: 'completed', unreported: true })
  })

  it('refuses a tool that is not installed or not signed in, and a chat with no folder', async () => {
    const missing = setup({ workspace: '/home/u/proj', tools: [{ tool: 'claude-code', name: 'Claude Code', signedIn: false }] })
    await expect(startDirect(missing.deps, missing.input)).rejects.toMatchObject({ status: 409, code: 'not_installed' })
    const out = setup({ workspace: '/home/u/proj', tools: [{ tool: 'claude-code', name: 'Claude Code', path: '/usr/bin/claude', signedIn: false }] })
    await expect(startDirect(out.deps, out.input)).rejects.toMatchObject({ status: 409, code: 'not_signed_in' })
    const none = setup({})
    await expect(startDirect(none.deps, none.input)).rejects.toBeInstanceOf(DirectError)
    await expect(startDirect(none.deps, none.input)).rejects.toMatchObject({ code: 'needs_sandbox' })
  })

  it('a second run in the same folder is refused while one runs', async () => {
    const { deps, input } = setup({ workspace: '/home/u/busy' })
    const first = await startDirect(deps, input)
    await expect(startDirect(deps, input)).rejects.toMatchObject({ status: 409, code: 'folder_busy' })
    await untilDirectEnds(first.id)
  })

  it('asks for the chat\'s tools only for a run of the chat\'s brain', async () => {
    const { deps, input } = setup({ workspace: '/home/u/brain' })
    const bridge = vi.fn(() => undefined)
    setCodingHost(hostWith({ tools: ['claude-code'], approve: async () => 'rejected', findRun: async () => ({ id: 'r', status: 'running' }) as never }))
    deps.ensureLive = async () => {}
    deps.host!.chatOf = async () => ({ workspace: '/home/u/brain', bridge })
    deps.host!.spawn = (() => {
      const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill(): void; pid: number }
      const stdout = new PassThrough(); const stderr = new PassThrough()
      Object.assign(child, { stdin: new PassThrough(), stdout, stderr, pid: 1, kill: () => {} })
      setTimeout(() => { stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })}\n`); stdout.end(); stderr.end(); child.emit('exit', 0) }, 5)
      return child as never
    }) as HostSpawn
    const finished = () => new Promise(resolve => setTimeout(resolve, 60))
    await startDirect(deps, input)
    await finished()
    expect(bridge).not.toHaveBeenCalled()
    await startDirect(deps, { ...input, brain: true })
    await finished()
    expect(bridge).toHaveBeenCalledTimes(1)
  })

  it('Stop ends a run on This computer, which the subagent service does not know', async () => {
    const { deps, input, runs } = setup({ workspace: '/home/u/stoppable' })
    // A tool that never answers: only its kill ends it.
    deps.host!.spawn = (_path, _args, _options) => {
      const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill(): void; pid: number }
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      Object.assign(child, { stdin: new PassThrough(), stdout, stderr, pid: 4243, kill: () => { stdout.end(); stderr.end(); child.emit('exit', null) } })
      return child as never
    }
    const run = await startDirect(deps, input)
    expect(stopDirect(deps, 'sess_a', run.id)).toBe(true)
    await untilDirectEnds(run.id)
    expect(runs.get(run.id)?.status).toBe('cancelled')
    expect(stopDirect(deps, 'sess_a', run.id)).toBe(false)
  })
})
