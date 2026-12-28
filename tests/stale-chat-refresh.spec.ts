/**
 * A live chat that mounted an older view of the owner's coding tools is refreshed at its next message, but only when it
 * has no turn and no open work (a refresh would lose the answer of work its old agent handed over).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { codingRevision } from '../src/coding/revision.ts'
import { setCodingHost } from '../src/coding/host.ts'
import { OpenDelegations } from '../src/delegation/open.ts'
import { SessionRoutes } from '../src/gateway/sessions.ts'
import { hostWith } from './support/coding-host.ts'
import { MemoryStore } from './support/memory-store.ts'

const owner = ownerId('alice')
const row = { id: 'sess_1', ownerId: owner } as never

async function world(over: { current?: string; status?: string; agent?: string; outdated?: boolean } = {}) {
  const store = new MemoryStore()
  await store.ensureOwner(owner)
  const open = new OpenDelegations()
  const mounted = new Map([['sess_1', { owner: 'alice', revision: 'old' }]])
  let current = over.current ?? 'new'
  setCodingHost(hostWith({ mounted, revision: async () => current }))
  const dispose = vi.fn(async () => undefined)
  const registry = new Map([['sess_1', { projector: { status: over.status ?? 'idle' } }]])
  const routes = new SessionRoutes({
    ctx: { agents: { get: () => undefined }, logger: { warn: vi.fn() }, get: () => undefined },
    setups: new Map(), setupFailures: new Map(), connectWatcher: { stop: vi.fn() }, browserRecorder: { forget: vi.fn() }, changes: { forget: vi.fn(), abandon: vi.fn() },
    approvals: { cancelAll: vi.fn() }, pendingBySession: new Map(),
    handles: new Map([['sess_1', { dispose, agent: { status: over.agent ?? 'idle' } }]]),
    sessionRegistry: { get: (id: string) => registry.get(id), unload: (id: string) => { registry.delete(id) } },
    openDelegations: open, store, outdated: new Map(over.outdated === undefined ? [] : [['sess_1', async () => over.outdated === true]]),
  } as never)
  return { routes, open, store, dispose, registry, setCurrent: (value: string) => { current = value } }
}

afterEach(() => { setCodingHost(undefined) })

describe('a live chat and the owner\'s coding tools', () => {
  it('gets a new agent at its next message after a sign-in, sign-out, preference or model change, when it is idle and nothing is open', async () => {
    const w = await world()
    await w.routes.refreshIfStale(row)
    expect(w.dispose).toHaveBeenCalledOnce()
    expect(w.registry.has('sess_1')).toBe(false)
  })

  it('keeps its agent while it works, waits for input or has delegated work open, so no result is lost', async () => {
    for (const over of [{ status: 'in_progress' }, { status: 'requires_action' }, { agent: 'running' }]) {
      const w = await world(over)
      await w.routes.refreshIfStale(row)
      expect(w.dispose).not.toHaveBeenCalled()
    }
    const open = await world()
    open.open.opened('sess_1', 'run_1')
    await open.routes.refreshIfStale(row)
    expect(open.dispose).not.toHaveBeenCalled()
    // A coding run of the chat that is still running counts as open work, even when nothing is registered open.
    const running = await world()
    await running.store.externalRuns.put(owner, { object: 'external_run', session_id: 'sess_1', name: 'Codex', provider: 'codex', prompt: 'p', created_at: 1, id: 'r1', status: 'running' })
    await running.routes.refreshIfStale(row)
    expect(running.dispose).not.toHaveBeenCalled()
    // Once the work has ended, the next message refreshes it.
    open.open.closed('sess_1', 'run_1')
    await open.routes.refreshIfStale(row)
    expect(open.dispose).toHaveBeenCalledOnce()
  })

  it('gets a new agent when its set-up is outdated: another brain, or a computer connected since', async () => {
    const [changed, same] = [await world({ current: 'old', outdated: true }), await world({ current: 'old', outdated: false })]
    await changed.routes.refreshIfStale(row)
    await same.routes.refreshIfStale(row)
    expect(changed.dispose).toHaveBeenCalledOnce()
    expect(same.dispose).not.toHaveBeenCalled()
  })

  it('leaves a chat that already knows the current tools alone', async () => {
    const w = await world({ current: 'old' })
    await w.routes.refreshIfStale(row)
    expect(w.dispose).not.toHaveBeenCalled()
  })
})

describe('the coding revision', () => {
  const base = { signedIn: ['claude-code' as const], preferred: 'claude-code' as const, models: {} }
  it('moves with a sign-in, a sign-out, "Use for coding" and a tool\'s default model, and not with their order', () => {
    const was = codingRevision(base)
    expect(codingRevision({ ...base, signedIn: ['claude-code', 'codex'] })).not.toBe(was)
    expect(codingRevision({ ...base, signedIn: [], preferred: undefined })).not.toBe(was)
    expect(codingRevision({ ...base, signedIn: ['claude-code', 'codex'], preferred: 'codex' })).not.toBe(codingRevision({ ...base, signedIn: ['claude-code', 'codex'] }))
    expect(codingRevision({ ...base, models: { 'claude-code': 'opus' } })).not.toBe(was)
    expect(codingRevision({ ...base, signedIn: ['codex', 'claude-code'] })).toBe(codingRevision({ ...base, signedIn: ['claude-code', 'codex'] }))
  })
})
