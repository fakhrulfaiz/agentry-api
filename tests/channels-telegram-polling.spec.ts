import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { worksWithoutWebhook, resolveChannels } from '../src/channels/config.ts'

const seen: { telegram: Array<Record<string, unknown>>; chat: Array<Record<string, unknown>>; pg: Array<Record<string, unknown>>; initialize: () => Promise<void> } = {
  telegram: [], chat: [], pg: [], initialize: () => Promise.resolve(),
}

vi.mock('chat', () => ({
  Chat: class {
    webhooks = {}
    constructor(options: Record<string, unknown>) { seen.chat.push(options) }
    onDirectMessage() {}
    onNewMention() {}
    onSlashCommand() {}
    onAction() {}
    initialize() { return seen.initialize() }
    shutdown() { return Promise.resolve() }
  },
}))
vi.mock('@chat-adapter/state-pg', () => ({ createPostgresState: (options: Record<string, unknown>) => { seen.pg.push(options); return { pg: true } } }))
vi.mock('@chat-adapter/telegram', () => ({ createTelegramAdapter: (options: Record<string, unknown>) => { seen.telegram.push(options); return {} } }))
vi.mock('@chat-adapter/slack', () => ({ createSlackAdapter: () => ({}) }))
vi.mock('pg', () => ({ Pool: class { end() { return Promise.resolve() } } }))

const { startChannelRuntime } = await import('../src/channels/runtime.ts')

const register = vi.fn(() => () => undefined)
const ctx = { logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() }, webServer: { register } } as unknown as Context
const gateway = { notifier: { attach: () => () => undefined } } as never
const store = {} as never

beforeEach(() => {
  seen.telegram = []; seen.chat = []; seen.pg = []; seen.initialize = () => Promise.resolve()
  register.mockClear()
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
})
afterEach(() => { vi.unstubAllGlobals() })

describe('channel runtime state and polling', () => {
  it('the Postgres edition still creates its own pool state and registers a webhook', async () => {
    const config = resolveChannels({ enabled: true, adapters: { telegram: { botToken: 'fake', secretToken: 's' } } })
    const stop = await startChannelRuntime({ ctx, config, databaseUrl: 'postgres://x', gateway, store })
    expect(seen.pg).toEqual([expect.objectContaining({ keyPrefix: 'agentry-channels', autoCreateSchema: false })])
    expect(register).toHaveBeenCalledTimes(1)
    await stop()
  })

  it('a channel saved with mode polling and no secretToken starts a polling Telegram adapter with the given state and no webhook route', async () => {
    const config = resolveChannels({ enabled: true, adapters: { telegram: { botToken: 'fake', mode: 'polling' } } })
    const state = { sqlite: true }
    const stop = await startChannelRuntime({ ctx, config, state, publicWebhooks: false, gateway, store })
    expect(seen.telegram[0]).toMatchObject({ mode: 'polling' })
    expect(seen.telegram[0]).not.toHaveProperty('secretToken')
    expect(seen.chat[0]!['state']).toBe(state)
    expect(seen.pg).toEqual([])
    expect(register).not.toHaveBeenCalled()
    await stop()
  })

  it('without a public address a webhook-only channel is skipped, not started', async () => {
    const config = resolveChannels({ enabled: true, adapters: { slack: { botToken: 'x', signingSecret: 'y' } } })
    const stop = await startChannelRuntime({ ctx, config, state: {}, publicWebhooks: false, gateway, store })
    expect(seen.chat).toEqual([])
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('slack needs a public address'))
    await stop()
  })

  it('a polling failure rejects the start (the caller retries with backoff) without throwing anything else', async () => {
    seen.initialize = () => Promise.reject(new Error('getaddrinfo ENOTFOUND api.telegram.org'))
    const config = resolveChannels({ enabled: true, adapters: { telegram: { botToken: 'fake', mode: 'polling' } } })
    await expect(startChannelRuntime({ ctx, config, state: {}, publicWebhooks: false, gateway, store })).rejects.toThrow(/ENOTFOUND/)
  })

  it('only Telegram in polling mode works without a webhook', () => {
    expect(worksWithoutWebhook('telegram', { mode: 'polling' })).toBe(true)
    expect(worksWithoutWebhook('telegram', { mode: 'auto' })).toBe(false)
    expect(worksWithoutWebhook('slack', { mode: 'polling' })).toBe(false)
  })
})
