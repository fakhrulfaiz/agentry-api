import { describe, expect, it } from 'vitest'
import { CHANNEL_ADAPTERS } from '../src/channels/catalog.ts'
import { ChannelConfigError, resolveChannels } from '../src/channels/config.ts'

describe('Chat SDK channel configuration', () => {
  it('keeps the gateway off by default and resolves configured first-party adapters', () => {
    expect(resolveChannels(undefined)).toEqual({ enabled: false, adapters: {} })
    const config = resolveChannels({ enabled: true, adapters: { telegram: { botToken: 'test-token', secretToken: 'test-secret' }, slack: { enabled: false } } })
    expect(config.enabled).toBe(true)
    expect(config.adapters.telegram?.enabled).toBe(true)
    expect(config.adapters.slack?.enabled).toBe(false)
  })

  it('accepts every adapter in the official and vendor-official platform catalog', () => {
    expect(CHANNEL_ADAPTERS.length).toBeGreaterThanOrEqual(18)
    for (const adapter of CHANNEL_ADAPTERS) {
      expect(resolveChannels({ enabled: true, adapters: { [adapter.id]: { enabled: true } } }).adapters[adapter.id]).toBeDefined()
    }
  })

  it('rejects unknown packages and configurations without an enabled adapter', () => {
    expect(() => resolveChannels({ enabled: true, adapters: { made_up: {} } })).toThrow(ChannelConfigError)
    expect(() => resolveChannels({ enabled: true, adapters: { telegram: { enabled: false } } })).toThrow(/at least one enabled adapter/)
  })
})
