import { describe, expect, it, vi } from 'vitest'
import { ConnectWatcher } from '../src/app-connect-watcher.ts'
import { AppToolError, buildArguments, parseAppToolSpec, validateAppToolName, type AppToolRecord } from '../src/app-tools.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { mountAgentTools } from '../src/mount-agent-tools.ts'
import { mountAgentryAppTools, AGENTRY_APP_TOOL_NAMES } from '../src/mount-agentry-apps.ts'
import { mountComposioAppTools } from '../src/mount-composio-app-tools.ts'
import { AGENTRY_AGENT_TOOLS } from '../src/builtin-agents.ts'
import { MemoryStore } from './support/memory-store.ts'

const spec = parseAppToolSpec({
  inputs: { query: { type: 'string' }, limit: { type: 'integer' }, tags: { type: 'string_list' } },
  required: ['query'],
  defaults: { limit: 10 },
  fixed: { verbose: false, user_id: 'me' },
  limits: { limit: 25 },
  map: { query: 'q' },
})

describe('app tool spec', () => {
  it('builds Composio arguments: defaults, limits, map, fixed values the model cannot change', () => {
    expect(buildArguments(spec, { query: 'inbox' })).toEqual({ q: 'inbox', limit: 10, verbose: false, user_id: 'me' })
    expect(buildArguments(spec, { query: 'x', limit: 900, tags: 'a, b', user_id: 'someone-else' })).toEqual({ q: 'x', limit: 25, tags: ['a', 'b'], verbose: false, user_id: 'me' })
    expect(() => buildArguments(spec, {})).toThrow(AppToolError)
  })

  it('refuses a bad spec and a bad name', () => {
    expect(() => parseAppToolSpec({ inputs: { a: { type: 'object' } } })).toThrow(AppToolError)
    expect(() => parseAppToolSpec({ inputs: { a: { type: 'string' } }, limits: { a: 5 } })).toThrow(AppToolError)
    expect(() => parseAppToolSpec({ inputs: { a: { type: 'string' } }, defaults: { b: 'x' } })).toThrow(AppToolError)
    expect(() => parseAppToolSpec({ inputs: Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`i${String(i)}`, { type: 'string' }])) })).toThrow(AppToolError)
    const none = new Set<string>()
    expect(validateAppToolName('gmail_list_labels', 'gmail', none, none)).toBe('gmail_list_labels')
    expect(() => validateAppToolName('list_labels', 'gmail', none, none)).toThrow(AppToolError)
    expect(() => validateAppToolName('gmail_search_emails', 'gmail', new Set(['gmail_search_emails']), none)).toThrow(AppToolError)
    expect(() => validateAppToolName('gmail_list_labels', 'gmail', none, new Set(['gmail_list_labels']))).toThrow(AppToolError)
  })
})

const record = (name: string, slug: string, app: string, write = false): AppToolRecord => ({ id: `t_${name}`, object: 'app_tool', name, app, slug, description: 'd', write, spec, created_at: 1, updated_at: 1 })

function mountWith(grants: Record<string, 'all' | string[]> | null, stored: AppToolRecord[], answer = () => ({ isError: false, text: '{}' })) {
  const registered = new Map<string, { execute(args: unknown, exec: unknown): Promise<string> }>()
  const sent: Array<{ tool_slug: string; arguments: Record<string, unknown> }> = []
  const handlers: Array<(exec: { name: string; arguments: unknown }, next: () => Promise<unknown>) => Promise<unknown>> = []
  const ctx = {
    tools: {
      register: (d: { name: string; execute(a: unknown, e: unknown): Promise<string> }) => { registered.set(d.name, d); return () => {} },
      execute: async (input: { calls: Array<{ arguments: { tools: typeof sent } }> }) => {
        sent.push(...input.calls[0]!.arguments.tools)
        const r = answer()
        return { results: [{ result: { isError: r.isError, content: [{ type: 'text', text: r.text }] } }] }
      },
    },
    on: (_e: string, fn: never) => { handlers.push(fn); return () => {} },
  }
  mountComposioAppTools(ctx as never, { serverLabel: 'composio', grants, stored, isWrite: slug => slug.includes('SEND'), sendPolicy: 'ask' })
  return { registered, sent, handlers }
}

describe('stored app tools', () => {
  const stored = [record('slack_find_channels', 'SLACK_FIND_CHANNELS', 'slack'), record('gmail_list_labels', 'GMAIL_LIST_LABELS', 'gmail')]

  it('are offered only to agents allowed the app, and run as a nested multi-execute call', async () => {
    const some = mountWith({ slack: 'all' }, stored)
    expect([...some.registered.keys()]).toEqual(['slack_find_channels'])
    expect([...mountWith(null, stored).registered.keys()]).toContain('gmail_list_labels')
    expect([...mountWith({}, stored).registered.keys()]).toEqual([])
    const ok = JSON.stringify({ successful: true, data: { results: [{ tool_slug: 'SLACK_FIND_CHANNELS', response: { successful: true, data: { channels: [] } } }] } })
    const run = mountWith({ slack: 'all' }, stored, () => ({ isError: false, text: ok }))
    await run.registered.get('slack_find_channels')!.execute({ query: 'dev' }, { callId: 'c1', signal: new AbortController().signal })
    expect(run.sent).toEqual([{ tool_slug: 'SLACK_FIND_CHANNELS', arguments: { q: 'dev', limit: 10, verbose: false, user_id: 'me' } }])
  })

  it('a write wrapper on a slug the approval rule would not ask for asks itself', async () => {
    const { handlers } = mountWith(null, [record('slack_pin_item', 'SLACK_PIN_ITEM', 'slack', true), record('slack_send_note', 'SLACK_SEND_NOTE', 'slack', true)])
    const reply = await handlers[0]!({ name: 'slack_pin_item', arguments: { query: 'x' } }, async () => 'next')
    expect(reply).toMatchObject({ kind: 'ask' })
    expect(await handlers[0]!({ name: 'slack_send_note', arguments: {} }, async () => 'next')).toBe('next')
  })
})

describe('Agentry app tools', () => {
  it('only the assistant lists them, and an assistant with no apps of its own can still grant any app', async () => {
    expect(AGENTRY_APP_TOOL_NAMES.every(name => AGENTRY_AGENT_TOOLS.includes(name))).toBe(true)
    const registered = new Map<string, { execute(a: unknown): Promise<string> }>()
    const ctx = { tools: { register: (d: never) => { registered.set((d as { name: string }).name, d); return () => {} } } }
    const store = new MemoryStore()
    const owner = ownerId('alice')
    await store.ensureOwner(owner)
    // callerGrants null (what the gateway passes the built-in assistant): `apps` is kept, not clamped to none.
    mountAgentTools(ctx as never, { owner, store, defaultModel: 'm', callerGrants: null, listTools: async () => [] })
    const created = JSON.parse(await registered.get('agent_create')!.execute({ name: 'Mailer', description: 'Reads my mail', apps: ['gmail'] })) as { id: string }
    expect((await store.agents.get(owner, created.id))?.apps).toEqual({ gmail: 'all' })
    mountAgentryAppTools(ctx as never, { owner, store, sessionId: 's', key: async () => undefined, url: 'http://x', watch: () => {}, reserved: async () => new Set(), isWrite: () => false })
    expect([...registered.keys()].filter(n => (AGENTRY_APP_TOOL_NAMES as readonly string[]).includes(n))).toEqual([...AGENTRY_APP_TOOL_NAMES])
    // No key stored: a plain answer pointing to Settings, not a crash.
    expect(JSON.parse(await registered.get('apps_list')!.execute({}))).toMatchObject({ error: expect.stringContaining('Settings') })
  })
})

describe('shared app tools', () => {
  it('other agents get only apps_list and apps_connect, limited to their own apps', async () => {
    const registered = new Map<string, { execute(a: unknown): Promise<string> }>()
    const ctx = { tools: { register: (d: never) => { registered.set((d as { name: string }).name, d); return () => {} } } }
    const watched: string[] = []
    mountAgentryAppTools(ctx as never, {
      owner: ownerId('alice'), store: new MemoryStore(), sessionId: 's', key: async () => 'k', url: 'http://x',
      watch: app => watched.push(app), reserved: async () => new Set(), isWrite: () => false,
      scope: 'shared', grants: { gmail: 'all', slack: [] },
    })
    expect([...registered.keys()].sort()).toEqual(['apps_connect', 'apps_list'])
    // slack has an empty grant (no tools), github is not granted: both refused before Composio is called.
    for (const app of ['slack', 'github']) {
      expect(JSON.parse(await registered.get('apps_connect')!.execute({ app }))).toMatchObject({ error: expect.stringContaining('may not use') })
    }
    expect(watched).toEqual([])
  })
})

describe('connect watcher', () => {
  it('posts one message when the app turns active, and nothing on timeout', async () => {
    vi.useFakeTimers()
    try {
      const deliver = vi.fn(async () => true)
      const states = [{ active: false }, undefined, { active: true, label: 'work' }]
      const watcher = new ConnectWatcher({ intervalMs: 3000, timeoutMs: 60_000 })
      expect(watcher.watch({ sessionId: 's1', app: 'gmail', read: async () => states.shift(), deliver })).toBe(true)
      expect(watcher.watch({ sessionId: 's1', app: 'gmail', read: async () => undefined, deliver })).toBe(false)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(deliver).toHaveBeenCalledTimes(1)
      expect(deliver).toHaveBeenCalledWith('App connected: gmail (work). Continue where you left off.')
      expect(watcher.size).toBe(0)

      const never = vi.fn(async () => true)
      watcher.watch({ sessionId: 's2', app: 'slack', read: async () => ({ active: false }), deliver: never })
      await vi.advanceTimersByTimeAsync(120_000)
      expect(never).not.toHaveBeenCalled()
      expect(watcher.size).toBe(0)

      watcher.watch({ sessionId: 's3', app: 'slack', read: async () => ({ active: false }), deliver: never })
      watcher.stop('s3')
      expect(watcher.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
