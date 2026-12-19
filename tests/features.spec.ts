import { describe, expect, it } from 'vitest'
import { FeatureConfigError, resolveFeatures } from '../src/features.ts'

describe('resolveFeatures', () => {
  it('defaults to everything on', () => {
    const features = resolveFeatures({})
    expect(features.enabled('bots')).toBe(true)
    expect(features.list()).toEqual({ bots: { enabled: true } })
  })

  it('config false disables bots', () => {
    expect(resolveFeatures({ config: { bots: false } }).enabled('bots')).toBe(false)
  })

  it('env list disables bots and wins over config true', () => {
    expect(resolveFeatures({ config: { bots: true }, env: 'bots' }).enabled('bots')).toBe(false)
    expect(resolveFeatures({ env: ' bots , ' }).enabled('bots')).toBe(false)
  })

  it('unknown id in env throws FeatureConfigError', () => {
    expect(() => resolveFeatures({ env: 'bots,kanban' })).toThrow(FeatureConfigError)
  })

  it('unknown id in config throws FeatureConfigError', () => {
    expect(() => resolveFeatures({ config: { kanban: false } as never })).toThrow(FeatureConfigError)
  })

  it('empty and whitespace env is ignored', () => {
    expect(resolveFeatures({ env: '' }).enabled('bots')).toBe(true)
    expect(resolveFeatures({ env: '  ' }).enabled('bots')).toBe(true)
  })
})
