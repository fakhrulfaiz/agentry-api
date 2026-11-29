import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { logEvent } from './support/fake-session-query.ts'
import type { RawConfig } from '../src/self-learning/config.ts'
import type { LearningPrincipal, SelfLearningService, TurnCompleteInput } from '../src/self-learning/contract.ts'
import { principalRoot } from '../src/self-learning/store.ts'
import { registerTurnHook } from '../src/self-learning/session.ts'
import plugin from '../src/self-learning.ts'

type Listener = (session: unknown, event: SessionEvent) => void

function harness(options: { getThrowsWhenMissing?: boolean; getThrowsFor?: string[] } = {}) {
  const services = new Map<string, unknown>()
  const listeners = new Map<string, Listener[]>()
  const ctx = {
    // Cordis reflection can report a provision without resolving or injecting it.
    reflect: {
      _getImpl: vi.fn((name: string) => {
        if (!services.has(name)) return undefined
        return { name, value: services.get(name) }
      }),
    },
    get: vi.fn((name: string) => {
      if (options.getThrowsFor?.includes(name) || (options.getThrowsWhenMissing === true && !services.has(name))) {
        throw new Error(`cannot get property "${name}" without inject`)
      }
      return services.get(name)
    }),
    provide: vi.fn((name: string, value: unknown) => {
      services.set(name, value)
      return () => { services.delete(name) }
    }),
    on: vi.fn((name: string, listener: Listener) => {
      const current = listeners.get(name) ?? []
      current.push(listener)
      listeners.set(name, current)
      return () => { listeners.set(name, (listeners.get(name) ?? []).filter(item => item !== listener)) }
    }),
  }
  return {
    ctx,
    services,
    hooks: (name: string) => listeners.get(name) ?? [],
    provide: (name: string, value: unknown) => { services.set(name, value) },
    service: () => services.get('selfLearning') as SelfLearningService,
    emit: (session: unknown, event: SessionEvent) => {
      for (const listener of [...(listeners.get('session/event') ?? [])]) listener(session, event)
    },
  }
}

/** Let the fire-and-forget turn work finish, including its async audit writes. */
async function flush(): Promise<void> {
  await new Promise<void>(resolve => setTimeout(resolve, 60))
  for (let i = 0; i < 4; i += 1) await new Promise<void>(resolve => setImmediate(resolve))
}

function config(root: string, extra: Partial<RawConfig> = {}): RawConfig {
  return { enabled: true, memoryDir: root, profileId: 'local', skillsDir: join(root, 'skills'), ...extra }
}

function session(id = 'sess_1', header: Record<string, unknown> = {}, messages?: readonly unknown[]): unknown {
  const result: Record<string, unknown> = { id, header }
  if (messages !== undefined) result['deriveMessages'] = () => messages
  return result
}

function userMessage(text: string): unknown {
  return { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

function toolMessage(text: string): unknown {
  return { role: 'tool', content: [{ type: 'text', text }], source: { kind: 'tool', callId: 'call_1' } }
}

function assistantMessage(text: string, model = 'model-1'): unknown {
  return { role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'test', model } }
}

function toolCallMessage(name: string, args: string): unknown {
  return { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name, arguments: args }], source: { kind: 'model', provider: 'test', model: 'model-1' } }
}

function skillMessage(name: string): unknown {
  return { role: 'user', content: [], source: { kind: 'skill-invocation', name, form: 'instructions' } }
}

type AuditRow = { action: string; detail?: unknown }

function auditRows(root: string, principal: LearningPrincipal): AuditRow[] {
  const path = join(principalRoot(root, principal), 'audit.jsonl')
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as AuditRow)
}

/** Poll rather than sleep: audit writes are async filesystem work off the DSH hot path. */
async function waitForAudit(root: string, principal: LearningPrincipal, action: string): Promise<AuditRow[]> {
  let rows: AuditRow[] = []
  await vi.waitFor(() => {
    rows = auditRows(root, principal)
    expect(rows.some(row => row.action === action)).toBe(true)
  })
  return rows
}

describe('self-learning native session hook', () => {
  let root: string
  const disposers: Array<() => void> = []

  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'self-learning-session-')) })
  afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose()
    rmSync(root, { recursive: true, force: true })
  })

  function boot(h: ReturnType<typeof harness>, extra: Partial<RawConfig> = {}): void {
    disposers.push(plugin.apply(h.ctx as never, config(root, extra)))
  }

  it('registers one session/event handler and the standalone agent listener when enabled, none when disabled', () => {
    const enabled = harness()
    boot(enabled)
    expect(enabled.ctx.on).toHaveBeenCalledTimes(3)
    expect(enabled.hooks('session/event')).toHaveLength(1)
    expect(enabled.hooks('agent/created')).toHaveLength(1)
    expect(enabled.hooks('internal/service')).toHaveLength(1)

    const disabled = harness()
    plugin.apply(disabled.ctx as never, { enabled: false })
    expect(disabled.ctx.on).not.toHaveBeenCalled()
    expect(disabled.hooks('session/event')).toHaveLength(0)
    expect(disabled.hooks('agent/created')).toHaveLength(0)
  })

  it('disposing apply unregisters the hook as well as the provided service', () => {
    const h = harness()
    const dispose = plugin.apply(h.ctx as never, config(root))
    expect(h.hooks('session/event')).toHaveLength(1)
    dispose()
    expect(h.hooks('session/event')).toHaveLength(0)
    expect(h.services.has('selfLearning')).toBe(false)
  })

  it('builds a TurnCompleteInput from the completed turn and the session transcript', async () => {
    const h = harness()
    boot(h, { profileId: 'alice' })
    const onTurnComplete = vi.fn<(input: TurnCompleteInput) => Promise<void>>(async () => {})
    h.service().onTurnComplete = onTurnComplete

    const messages = [userMessage('plan the release'), skillMessage('release-skill'), toolMessage('listed'), assistantMessage('done', 'model-2')]
    h.emit(session('sess_1', {}, messages), logEvent('turn/start', { turn: 2 }, 1))
    h.emit(session('sess_1', {}, messages), logEvent('tool/call', { name: 'list' }, 2))
    h.emit(session('sess_1', {}, messages), logEvent('tool/result', {}, 3))
    h.emit(session('sess_1', {}, messages), logEvent('turn/end', { turn: 2, reason: { kind: 'completed' } }, 4))
    await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1))

    expect(onTurnComplete).toHaveBeenCalledTimes(1)
    expect(onTurnComplete.mock.calls[0]?.[0]).toMatchObject({
      principal: { kind: 'profile', id: 'alice' },
      sessionId: 'sess_1',
      finalText: 'done',
      transcript: [
        { role: 'user', text: 'plan the release' },
        { role: 'tool', text: 'listed' },
        { role: 'assistant', text: 'done' },
      ],
      userTurn: 2,
      toolIterations: 1,
      loadedSkillNames: ['release-skill'],
      model: 'test/model-2',
      trigger: 'user',
    })
  })

  it('gives the reviewer a provider-qualified model (a bare name has no adapter: NO_ADAPTER, empty answers)', async () => {
    const h = harness()
    ;(h.ctx as Record<string, unknown>)['agentDefaultModel'] = { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) }
    boot(h)
    const onTurnComplete = vi.fn<(input: TurnCompleteInput) => Promise<void>>(async () => {})
    h.service().onTurnComplete = onTurnComplete
    const bare = { role: 'assistant', content: [{ type: 'text', text: 'done' }], source: { kind: 'model', model: 'deepseek-flash' } }
    const messages = [userMessage('hello'), bare]
    h.emit(session('sess_1', {}, messages), logEvent('turn/start', { turn: 1 }, 1))
    h.emit(session('sess_1', {}, messages), logEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))
    await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1))
    expect(onTurnComplete.mock.calls[0]?.[0].model).toBe('deepseek-official/deepseek-flash')
  })

  it('shows assistant tool calls (name and clipped arguments) to the reviewer', async () => {
    const h = harness()
    boot(h)
    const onTurnComplete = vi.fn<(input: TurnCompleteInput) => Promise<void>>(async () => {})
    h.service().onTurnComplete = onTurnComplete
    const long = JSON.stringify({ command: `git tag v1 ${'x'.repeat(500)}` })
    const messages = [userMessage('tag it'), toolCallMessage('bash', long), toolMessage('ok'), assistantMessage('tagged')]
    h.emit(session('sess_1', {}, messages), logEvent('turn/start', { turn: 1 }, 1))
    h.emit(session('sess_1', {}, messages), logEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))
    await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1))

    const slices = onTurnComplete.mock.calls[0]?.[0].transcript ?? []
    const call = slices.find(slice => slice.text.startsWith('(tool call) bash'))
    expect(call?.role).toBe('assistant')
    expect(call?.text).toContain('git tag v1')
    expect(call?.text.length).toBeLessThan(340)
    expect(onTurnComplete.mock.calls[0]?.[0].finalText).toBe('tagged')
  })

  it('ignores interrupted, aborted, error and non-turn events', async () => {
    const h = harness()
    boot(h)
    const onTurnComplete = vi.fn<(input: TurnCompleteInput) => Promise<void>>(async () => {})
    h.service().onTurnComplete = onTurnComplete
    const messages = [assistantMessage('partial')]

    h.emit(session('sess_1', {}, messages), logEvent('turn/end', { reason: { kind: 'interrupted' } }, 2))
    h.emit(session('sess_1', {}, messages), logEvent('turn/end', { reason: { kind: 'aborted' } }, 3))
    h.emit(session('sess_1', {}, messages), logEvent('turn/end', { reason: { kind: 'error', error: { message: 'boom', code: 'E' } } }, 4))
    h.emit(session('sess_1', {}, messages), logEvent('assistant/message', {}, 5))
    await flush()

    expect(onTurnComplete).not.toHaveBeenCalled()
  })

  it('skips sessions whose header origin is subagent', async () => {
    const h = harness()
    boot(h)
    const onTurnComplete = vi.fn<(input: TurnCompleteInput) => Promise<void>>(async () => {})
    h.service().onTurnComplete = onTurnComplete
    h.emit(session('child_1', { origin: 'subagent', parentSession: 'sess_1' }, [assistantMessage('done')]),
      logEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))
    await flush()
    expect(onTurnComplete).not.toHaveBeenCalled()
  })

  it('uses a synchronous learningIdentity service when one is provided', async () => {
    const h = harness()
    boot(h)
    const principalFor = vi.fn(() => ({ kind: 'owner', id: 'owner-7' } as const))
    h.provide('learningIdentity', { principalFor })
    const onTurnComplete = vi.fn<(input: TurnCompleteInput) => Promise<void>>(async () => {})
    h.service().onTurnComplete = onTurnComplete
    const target = session('sess_1', {}, [assistantMessage('done')])

    h.emit(target, logEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))
    await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1))

    expect(principalFor).toHaveBeenCalledWith(target)
    expect(onTurnComplete.mock.calls[0]?.[0].principal).toEqual({ kind: 'owner', id: 'owner-7' })
  })

  it('awaits an asynchronously resolved identity service and an async principalFor', async () => {
    const h = harness()
    boot(h)
    h.provide('learningIdentity', Promise.resolve({
      principalFor: async () => ({ kind: 'owner', id: 'owner-8' } as const),
    }))
    const onTurnComplete = vi.fn<(input: TurnCompleteInput) => Promise<void>>(async () => {})
    h.service().onTurnComplete = onTurnComplete

    h.emit(session('sess_1', {}, [assistantMessage('done')]), logEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))
    await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1))
    expect(onTurnComplete.mock.calls[0]?.[0].principal).toEqual({ kind: 'owner', id: 'owner-8' })
  })

  it('audits a rejected identity lookup and skips the turn without a fallback principal', async () => {
    const h = harness()
    boot(h, { profileId: 'alice' })
    h.provide('learningIdentity', { principalFor: () => Promise.reject(new Error('identity service down')) })
    const onTurnComplete = vi.fn<(input: TurnCompleteInput) => Promise<void>>(async () => {})
    h.service().onTurnComplete = onTurnComplete

    h.emit(session('sess_1', {}, [assistantMessage('done')]), logEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))
    const audit = await waitForAudit(root, { kind: 'profile', id: 'alice' }, 'identity-error')

    expect(onTurnComplete).not.toHaveBeenCalled()
    expect(audit).toEqual([
      expect.objectContaining({
        action: 'identity-error',
        detail: expect.objectContaining({ message: 'identity service down', sessionId: 'sess_1' }),
      }),
    ])
  })

  it('uses the default profile when an unregistered learningIdentity makes ctx.get throw', async () => {
    const h = harness({ getThrowsWhenMissing: true })
    boot(h, { profileId: 'alice' })
    const onTurnComplete = vi.fn<(input: TurnCompleteInput) => Promise<void>>(async () => {})
    h.service().onTurnComplete = onTurnComplete

    h.emit(session('sess_1', {}, [assistantMessage('done')]), logEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))
    await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1))

    // Absence is decided by Cordis reflection, not by catching a lookup error.
    expect(h.ctx.get.mock.calls.filter(call => call[0] === 'learningIdentity')).toEqual([])
    expect(onTurnComplete.mock.calls[0]?.[0].principal).toEqual({ kind: 'profile', id: 'alice' })
  })

  it('audits a throwing lookup for a present identity service instead of falling back', async () => {
    const h = harness({ getThrowsFor: ['learningIdentity'] })
    boot(h, { profileId: 'alice' })
    h.provide('learningIdentity', { principalFor: () => ({ kind: 'owner', id: 'owner-9' }) })
    const onTurnComplete = vi.fn<(input: TurnCompleteInput) => Promise<void>>(async () => {})
    h.service().onTurnComplete = onTurnComplete

    h.emit(session('sess_1', {}, [assistantMessage('done')]), logEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))
    const audit = await waitForAudit(root, { kind: 'profile', id: 'alice' }, 'identity-error')

    expect(onTurnComplete).not.toHaveBeenCalled()
    expect(audit[0]?.detail).toEqual(expect.objectContaining({
      message: 'cannot get property "learningIdentity" without inject',
      sessionId: 'sess_1',
    }))
  })

  it('rejects an invalid identity principal instead of using a global or null owner', async () => {
    const h = harness()
    boot(h)
    h.provide('learningIdentity', { principalFor: () => ({ kind: 'global', id: 'global' }) })
    const onTurnComplete = vi.fn<(input: TurnCompleteInput) => Promise<void>>(async () => {})
    h.service().onTurnComplete = onTurnComplete

    h.emit(session('sess_1', {}, [assistantMessage('done')]), logEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))
    await waitForAudit(root, { kind: 'profile', id: 'local' }, 'identity-error')
    expect(onTurnComplete).not.toHaveBeenCalled()
  })

  it('marks scheduled and delegated origins as their trigger', async () => {
    for (const [origin, trigger] of [['scheduled', 'scheduled'], ['delegated', 'delegated']] as const) {
      const h = harness()
      boot(h)
      const onTurnComplete = vi.fn<(input: TurnCompleteInput) => Promise<void>>(async () => {})
      h.service().onTurnComplete = onTurnComplete
      h.emit(session('sess_1', { origin }, [assistantMessage('done')]), logEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))
      await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1))
      expect(onTurnComplete.mock.calls[0]?.[0].trigger).toBe(trigger)
      disposers.pop()?.()
    }
  })

  it('queries the DSH sessions store once when the session has no transcript surface', async () => {
    const h = harness()
    boot(h)
    const deriveMessages = vi.fn(() => [userMessage('from store'), assistantMessage('done')])
    const get = vi.fn(() => ({ deriveMessages }))
    h.provide('sessions', { get })
    const onTurnComplete = vi.fn<(input: TurnCompleteInput) => Promise<void>>(async () => {})
    h.service().onTurnComplete = onTurnComplete

    h.emit(session('sess_1'), logEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))
    await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1))

    expect(get).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledWith('sess_1')
    expect(deriveMessages).toHaveBeenCalledTimes(1)
    expect(onTurnComplete.mock.calls[0]?.[0].transcript).toEqual([
      { role: 'user', text: 'from store' },
      { role: 'assistant', text: 'done' },
    ])
  })

  it('passes an empty slice and records a concern when no transcript surface exists', async () => {
    const h = harness()
    boot(h)
    const onTurnComplete = vi.fn<(input: TurnCompleteInput) => Promise<void>>(async () => {})
    h.service().onTurnComplete = onTurnComplete

    h.emit(session('sess_1'), logEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))
    await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1))
    await waitForAudit(root, { kind: 'profile', id: 'local' }, 'transcript-unavailable')

    expect(onTurnComplete.mock.calls[0]?.[0].transcript).toEqual([])
  })

  it('bounds the transcript to the configured review input ceiling', async () => {
    const h = harness()
    boot(h, { limits: { maxReviewInputChars: 12 } })
    const onTurnComplete = vi.fn<(input: TurnCompleteInput) => Promise<void>>(async () => {})
    h.service().onTurnComplete = onTurnComplete

    h.emit(session('sess_1', {}, [userMessage('x'.repeat(100)), assistantMessage('done')]),
      logEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))
    await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1))

    const transcript = onTurnComplete.mock.calls[0]?.[0].transcript ?? []
    expect(transcript.reduce((total, item) => total + item.text.length, 0)).toBeLessThanOrEqual(12)
    expect(transcript.at(-1)).toEqual({ role: 'assistant', text: 'done' })
  })

  it('swallows onTurnComplete failures and audit rows them without disturbing dispatch', async () => {
    const h = harness()
    boot(h)
    const onTurnComplete = vi.fn<(input: TurnCompleteInput) => Promise<void>>(async () => { throw new Error('review exploded') })
    h.service().onTurnComplete = onTurnComplete

    expect(() => h.emit(session('sess_1', {}, [assistantMessage('done')]),
      logEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))).not.toThrow()
    await vi.waitFor(() => expect(onTurnComplete).toHaveBeenCalledTimes(1))
    const audit = await waitForAudit(root, { kind: 'profile', id: 'local' }, 'turn-error')

    expect(audit[0]?.detail).toEqual(expect.objectContaining({ message: 'review exploded' }))
  })

  it('registerTurnHook audits synchronous handler failures without throwing into DSH', async () => {
    const h = harness()
    const appendAudit = vi.fn(async () => {})
    const store = { appendAudit } as never
    const service = { onTurnComplete: async () => {} } as unknown as SelfLearningService
    const configValue = { ...{
      enabled: true,
      profileId: 'local',
      memoryDir: root,
      review: false,
      skillsDir: join(root, 'skills'),
      model: undefined,
      curator: { consolidate: false },
      cadence: { turns: 10, toolIterations: 10 },
      limits: {
        maxCharsPerMemory: 2200,
        maxUserChars: 1375,
        maxReviewInputChars: 24000,
        maxReviewCallsPerHour: 30,
        maxReviewsPerDay: 200,
        maxReviewTokensPerMonth: 5_000_000,
      },
    } }
    const dispose = registerTurnHook(h.ctx as never, service, configValue, store)
    const hooks = h.hooks('session/event')
    expect(hooks).toHaveLength(1)
    // A session whose header getter throws must not escape the listener.
    const badSession = { id: 'sess_1', get header() { throw new Error('bad header') } }
    expect(() => hooks[0]!(badSession, logEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2))).not.toThrow()
    await vi.waitFor(() => expect(appendAudit).toHaveBeenCalled())
    dispose()
  })

  it('hashes the default profile id into the audit path (no raw id in the path)', () => {
    const principal = { kind: 'profile', id: 'alice' } as const
    const expected = createHash('sha256').update('alice', 'utf8').digest('hex')
    expect(principalRoot(root, principal)).toBe(join(root, 'profile', expected))
  })
})
