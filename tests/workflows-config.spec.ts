import { describe, expect, it } from 'vitest'
import { Config } from '../src/index.ts'

const base = { workspaces: '/w', auth: { mode: 'development' as const, devKey: { key: 'k', owner: 'dev' } }, database: { url: 'postgres://x' } }

describe('workflow config', () => {
  it('has defaults', () => {
    expect(Config(base).workflow).toEqual({ maxConcurrentSteps: 4, stepTimeoutMs: 1_800_000, scheduleTickMs: 30_000, maxStepsPerRun: 500 })
  })

  it.each([
    [{ maxConcurrentSteps: 0 }], [{ maxConcurrentSteps: 17 }], [{ maxConcurrentSteps: 1.5 }], [{ stepTimeoutMs: 0 }], [{ scheduleTickMs: 100 }], [{ maxStepsPerRun: 0 }],
  ])('refuses %j at startup', (workflow) => {
    expect(() => Config({ ...base, workflow })).toThrow(/workflow\./)
  })
})
