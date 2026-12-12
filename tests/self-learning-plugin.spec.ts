import { describe, expect, it, vi } from 'vitest'

function fakeContext() {
  const services = new Map<string, unknown>()
  const disposers: Array<() => void> = []
  const on = vi.fn(() => () => {})
  const effect = vi.fn((fn: () => unknown) => {
    const result = fn()
    return typeof result === 'function' ? result : () => {}
  })
  const provide = vi.fn((name: string, value: unknown) => {
    services.set(name, value)
    const dispose = () => { services.delete(name) }
    disposers.push(dispose)
    return dispose
  })
  const get = vi.fn((name: string) => services.get(name))
  const ctx = { get, provide, effect, on }
  const dispose = () => { for (const fn of disposers.splice(0)) fn() }
  return { ctx, get, provide, effect, on, dispose }
}

describe('self-learning plugin', () => {
  it('exports name and a default export function with apply', async () => {
    const mod = await import('../src/self-learning.ts')
    expect(mod.name).toBe('self-learning')
    expect(typeof mod.default).toBe('function')
    expect(typeof mod.default.apply).toBe('function')
  })

  it('with enabled: false, registers no hooks and provides a disabled service', async () => {
    const mod = await import('../src/self-learning.ts')
    const { ctx, on, effect } = fakeContext()
    await mod.default.apply(ctx as never, { enabled: false } as never)
    expect(on).not.toHaveBeenCalled()
    expect(effect).not.toHaveBeenCalled()
    const service = ctx.get('selfLearning') as { isEnabled(): boolean } | undefined
    expect(service).toBeDefined()
    expect(service!.isEnabled()).toBe(false)
  })

  it('with enabled: true, provides selfLearning once and disposing unregisters it', async () => {
    const mod = await import('../src/self-learning.ts')
    const { ctx, provide, dispose } = fakeContext()
    await mod.default.apply(ctx as never, { enabled: true, memoryDir: '/tmp/self-learning' } as never)
    expect(provide).toHaveBeenCalledTimes(1)
    expect(provide).toHaveBeenCalledWith('selfLearning', expect.any(Object))
    const service = ctx.get('selfLearning') as { isEnabled(): boolean } | undefined
    expect(service).toBeDefined()
    expect(service!.isEnabled()).toBe(true)
    dispose()
    expect(ctx.get('selfLearning')).toBeUndefined()
  })
})
