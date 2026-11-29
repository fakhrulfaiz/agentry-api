import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  MAX_MEMORY_CHARS,
  MAX_REVIEW_CALLS_PER_HOUR,
  MAX_REVIEW_INPUT_CHARS,
  resolveConfig,
} from '../src/self-learning/config.ts'
import { ConfigError, type LearningPrincipal, type Proposal, type SelfLearningService } from '../src/self-learning/contract.ts'

const defaultMemoryDir = join(homedir(), '.dsh', 'agentry-self-learning')
const configuredHome = process.env['DSH_HOME']?.trim()
const defaultSkillsDir = join(configuredHome === undefined || configuredHome === '' ? join(homedir(), '.dsh') : configuredHome, 'skills')

const defaults = {
  enabled: false,
  profileId: 'local',
  memoryDir: defaultMemoryDir,
  review: false,
  skillsDir: defaultSkillsDir,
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
}

describe('resolveConfig', () => {
  it('returns the documented defaults when fields are absent', () => {
    expect(resolveConfig({})).toEqual(defaults)
    expect(resolveConfig({ cadence: {}, limits: {} })).toEqual(defaults)
  })

  it('merges supplied fields with defaults', () => {
    expect(resolveConfig({
      enabled: true,
      memoryDir: '/tmp/learning',
      profileId: 'tester',
      review: true,
      skillsDir: '/tmp/my-skills',
      model: 'small-model',
      curator: { consolidate: true },
      cadence: { turns: 3 },
      limits: { maxUserChars: 900 },
    })).toEqual({
      enabled: true,
      profileId: 'tester',
      memoryDir: '/tmp/learning',
      review: true,
      skillsDir: '/tmp/my-skills',
      model: 'small-model',
      curator: { consolidate: true },
      cadence: { turns: 3, toolIterations: 10 },
      limits: {
        maxCharsPerMemory: 2200,
        maxUserChars: 900,
        maxReviewInputChars: 24000,
        maxReviewCallsPerHour: 30,
        maxReviewsPerDay: 200,
        maxReviewTokensPerMonth: 5_000_000,
      },
    })
  })

  it('short-circuits when disabled without requiring memoryDir', () => {
    expect(resolveConfig({ enabled: false })).toEqual(defaults)
    expect(resolveConfig({ enabled: false, memoryDir: '   ' }).enabled).toBe(false)
    expect(resolveConfig({ enabled: false, memoryDir: '   ' }).memoryDir).toBe(defaultMemoryDir)
  })

  it('throws ConfigError naming self-learning.memoryDir when enabled with a blank memoryDir', () => {
    for (const memoryDir of [undefined, '', '  \t']) {
      expect(() => resolveConfig({ enabled: true, memoryDir })).toThrowError(ConfigError)
      expect(() => resolveConfig({ enabled: true, memoryDir })).toThrowError(/self-learning\.memoryDir/)
    }
  })

  it.each([
    ['turns', 1.5],
    ['turns', 0],
    ['turns', -2],
    ['toolIterations', 2.5],
    ['toolIterations', 0],
    ['toolIterations', -1],
  ])('rejects a non-integer or non-positive cadence.%s (%s)', (field, value) => {
    expect(() => resolveConfig({ cadence: { [field]: value } })).toThrowError(ConfigError)
    expect(() => resolveConfig({ cadence: { [field]: value } })).toThrowError(
      new RegExp(`self-learning\\.cadence\\.${field}`),
    )
  })

  it('clamps limits above the hard ceilings', () => {
    const resolved = resolveConfig({
      limits: {
        maxCharsPerMemory: 20000,
        maxUserChars: 9000,
        maxReviewInputChars: 100000,
        maxReviewCallsPerHour: 5000,
      },
    })
    expect(resolved.limits).toEqual({
      maxCharsPerMemory: MAX_MEMORY_CHARS,
      maxUserChars: MAX_MEMORY_CHARS,
      maxReviewInputChars: MAX_REVIEW_INPUT_CHARS,
      maxReviewCallsPerHour: MAX_REVIEW_CALLS_PER_HOUR,
      maxReviewsPerDay: 200,
      maxReviewTokensPerMonth: 5_000_000,
    })
    expect([MAX_MEMORY_CHARS, MAX_REVIEW_INPUT_CHARS, MAX_REVIEW_CALLS_PER_HOUR]).toEqual([8000, 60000, 1000])
  })

  it('resolves an empty model to undefined', () => {
    expect(resolveConfig({ model: '' }).model).toBeUndefined()
    expect(resolveConfig({ model: '   ' }).model).toBeUndefined()
    expect(resolveConfig({ model: 'cheap-route' }).model).toBe('cheap-route')
  })
})

describe('plugin apply config validation', () => {
  it('throws ConfigError at apply time for invalid config', async () => {
    const mod = await import('../src/self-learning.ts')
    const ctx = { get: () => undefined, provide: () => () => {}, effect: () => () => {}, on: () => () => {} }
    await expect(Promise.resolve().then(() => mod.default.apply(ctx as never, { enabled: true, memoryDir: '' })))
      .rejects.toBeInstanceOf(ConfigError)
  })
})

// Compile-time contract check: the shared vocabulary stays usable across phases.
const principal: LearningPrincipal = { kind: 'owner', id: 'owner-1' }
const proposals: Proposal[] = [
  { kind: 'skill', skill: { name: 'x', description: 'y', body: 'z', provenance: { sessionId: 's', model: 'm', at: 'now', trigger: 'user' } } },
  { kind: 'memory', memory: { kind: 'user', content: 'c', provenance: { sessionId: 's', model: 'm', at: 'now', trigger: 'user' } } },
  { kind: 'none', reason: 'no change' },
]
void principal
void proposals
type ServiceShape = SelfLearningService
void (undefined as unknown as ServiceShape | undefined)
