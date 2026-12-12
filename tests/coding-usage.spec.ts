/**
 * Usage and plan windows of coding runs: what a recorded Claude Code stream gives, that a run never reaches the usage
 * ledger, how windows are kept per owner and tool, and what the parent and the web app are told.
 */
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ownerId, type OwnerId } from '../src/auth/authenticator.ts'
import type { PlanWindow } from '../src/coding/adapter.ts'
import { setCodingHost } from '../src/coding/host.ts'
import { codingProvider, release, reserve } from '../src/coding/run.ts'
import { ExternalRunRecorder } from '../src/coding/service.ts'
import { runResource, type ExternalRun } from '../src/coding/runs.ts'
import { CodingSettings, planOf } from '../src/coding/settings.ts'
import { OwnerSecrets } from '../src/secrets/owner-secrets.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { MemoryStore } from './support/memory-store.ts'
import { hostWith } from './support/coding-host.ts'
import { localSubprocess } from './support/local-subprocess.ts'

/** A fake `claude` that prints the frames in FAKE_FRAMES (a JSON array, one per line) and exits. */
const FAKE_CLI = `
let stdin = ''
process.stdin.on('data', (c) => { stdin += c })
process.stdin.on('end', () => {
  if (process.env.FAKE_HANG) { setInterval(() => undefined, 1000); return }
  for (const frame of JSON.parse(process.env.FAKE_FRAMES || '[]')) process.stdout.write(JSON.stringify(frame) + '\\n')
  process.exit(Number(process.env.FAKE_EXIT || 0))
})
`

const NOW = Math.floor(Date.now() / 1000)
const rateLimit = (info: Record<string, unknown>): Record<string, unknown> => ({ type: 'rate_limit_event', rate_limit_info: info, uuid: 'u', session_id: 's' })
const success = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ type: 'result', subtype: 'success', is_error: false, result: 'All done', session_id: 's', ...extra })
const init = { type: 'system', subtype: 'init', session_id: 's' }

let dir: string
let work: string
let recorded: ExternalRun[]
const owner = ownerId('o1')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'coding-usage-'))
  work = join(dir, 'work')
  mkdirSync(work)
  const script = join(dir, 'claude')
  writeFileSync(script, `#!${process.execPath}\n${FAKE_CLI}`)
  chmodSync(script, 0o755)
  process.env['AGENTRY_CLAUDE_CODE_COMMAND'] = script
  recorded = []
  setCodingHost(hostWith({ credential: async () => 'tok', record: async (_o, run) => { recorded.push(structuredClone(run)) } }))
})

afterEach(() => {
  setCodingHost(undefined)
  release('sbx_1')
  delete process.env['AGENTRY_CLAUDE_CODE_COMMAND']
  delete process.env['FAKE_FRAMES']
  delete process.env['FAKE_EXIT']
  delete process.env['FAKE_HANG']
})

/** Run the fake CLI with these frames; answers what the parent reads. */
async function run(frames: unknown[], timeoutMs?: number): Promise<string> {
  process.env['FAKE_FRAMES'] = JSON.stringify(frames)
  if (timeoutMs !== undefined) setCodingHost(hostWith({ credential: async () => 'tok', timeoutMs, record: async (_o, r) => { recorded.push(structuredClone(r)) } }))
  reserve('sbx_1', { tool: 'claude-code' })
  const provider = codingProvider({ name: 'coding-sbx_1', owner, sandboxId: 'sbx_1', subprocess: localSubprocess, logger: { warn: vi.fn() } })
  const started = await provider.start!({ cwd: work, signal: new AbortController().signal, prompt: [{ type: 'text', text: 'task' }], parent: { session: { id: 'sess_a' } } } as never)
  const result = await started.result
  return result.output.map(block => block.type === 'text' ? block.text : '').join('')
}

const last = (): ExternalRun => recorded.at(-1)!

describe('usage and windows of a run', () => {
  it('reads tokens, cost and windows from a recorded stream, and warns the parent at 80%', async () => {
    const text = await run([
      init,
      rateLimit({ status: 'allowed_warning', resetsAt: NOW + 3600, rateLimitType: 'five_hour', utilization: 0.8 }),
      rateLimit({ status: 'allowed', resetsAt: NOW + 86_400, rateLimitType: 'seven_day', utilization: 31 }),
      success({
        total_cost_usd: 0.42,
        modelUsage: {
          'claude-opus': { inputTokens: 1000, outputTokens: 200, cacheReadInputTokens: 5000, cacheCreationInputTokens: 300, costUSD: 0.4 },
          'claude-haiku': { inputTokens: 50, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.02 },
        },
      }),
    ])
    expect(last().usage).toEqual({ input_tokens: 1050, output_tokens: 210, cached_tokens: 5000, cost_estimate_usd: 0.42 })
    expect(last().plan).toEqual([
      { window: 'five_hour', label: '5-hour', used: 0.8, resets_at: NOW + 3600, status: 'warning' },
      { window: 'weekly', label: 'Weekly', used: 0.31, resets_at: NOW + 86_400, status: 'ok' },
    ])
    expect(text).toContain('5-hour limit 80% used')
    expect(text).not.toContain('Weekly limit')
    // The web app's resource carries them too.
    expect(runResource(last())).toMatchObject({ run_status: 'completed', failure: null, usage: { input_tokens: 1050 }, plan: [{ window: 'five_hour' }, { window: 'weekly' }] })
  })

  it('shows nothing for a stream without usage or windows, and no 80% line below it', async () => {
    const text = await run([init, rateLimit({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.2, resetsAt: NOW + 60 }), success()])
    expect(last().usage).toBeUndefined()
    expect(text).not.toContain('Plan:')
    const bare = await run([init, success()])
    expect(last().plan).toBeUndefined()
    expect(bare).not.toContain('Plan:')
    expect(runResource(last())).toMatchObject({ usage: null, plan: [], changes: [], failure: null })
  })

  it('keeps a missing share and a missing reset time as null', async () => {
    await run([init, rateLimit({ status: 'allowed', rateLimitType: 'five_hour' }), success()])
    expect(last().plan).toEqual([{ window: 'five_hour', label: '5-hour', used: null, resets_at: null, status: 'ok' }])
  })

  it('a rejected window fails the run as limit, with the reset time in the reason', async () => {
    process.env['FAKE_EXIT'] = '1'
    const reset = NOW + 7200
    const text = await run([init, rateLimit({ status: 'rejected', resetsAt: reset, rateLimitType: 'five_hour', utilization: 1 }), { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'stopped' }])
    const when = new Date(reset * 1000).toISOString().slice(0, 16).replace('T', ' ')
    expect(last()).toMatchObject({ status: 'failed', failure: 'limit' })
    expect(last().error).toContain(`resets ${when} UTC`)
    expect(text).toContain(`resets ${when} UTC`)
    expect(text).toContain('Do not write the code yourself')
    expect(runResource(last())).toMatchObject({ run_status: 'failed', failure: 'limit' })
  })

  it('names a run that ends without a result as other, and one that hits the time limit as timeout', async () => {
    await run([init])
    expect(last()).toMatchObject({ status: 'failed', failure: 'other' })
    process.env['FAKE_HANG'] = '1'
    await run([init], 300)
    expect(last()).toMatchObject({ status: 'failed', failure: 'timeout' })
    expect(runResource(last())).toMatchObject({ run_status: 'failed', failure: 'timeout' })
  })
})

describe('a run never enters the usage ledger', () => {
  it('records tokens and cost on the run and adds no ledger row', async () => {
    const store = new MemoryStore()
    await store.ensureOwner(owner)
    const registry = new SessionRegistry()
    const recorder = new ExternalRunRecorder({ store: () => store, registry, agentId: () => 'agent_x' })
    setCodingHost(hostWith({ credential: async () => 'tok', record: async (who, r) => { await recorder.record(who as OwnerId, r) } }))
    await run([init, success({ total_cost_usd: 1.5, modelUsage: { m: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 1.5 } } })])
    const stored = (await store.externalRuns.list(owner, 'sess_a'))[0]!
    expect(stored.usage).toMatchObject({ cost_estimate_usd: 1.5 })
    expect(await store.usage.list(owner, 0, NOW + 1_000_000)).toEqual([])
  })
})

describe('plan windows per owner and tool', () => {
  const win = (window: PlanWindow['window'], used: number | null, over: Partial<PlanWindow> = {}): PlanWindow => ({ window, label: window === 'five_hour' ? '5-hour' : 'Weekly', used, resets_at: NOW + 3600, status: 'ok', ...over })
  let settings: CodingSettings

  beforeEach(async () => {
    const store = new MemoryStore()
    await store.ensureOwner(owner)
    settings = new CodingSettings(new OwnerSecrets({ key: 'k'.repeat(48), store: () => store, warn: () => undefined }))
  })

  it('a newer window replaces an older one of the same kind and leaves the others, the models and preferred', async () => {
    await settings.write(owner, { preferred: 'claude-code', model: { tool: 'claude-code', model: 'opus' } })
    await settings.recordPlan(owner, 'claude-code', [win('five_hour', 0.5), win('weekly', 0.2)], NOW - 100)
    await settings.recordPlan(owner, 'claude-code', [win('five_hour', 0.9, { status: 'warning' })], NOW)
    const prefs = await settings.read(owner)
    expect(planOf(prefs, 'claude-code', NOW).plan).toEqual([win('five_hour', 0.9, { status: 'warning' }), win('weekly', 0.2)])
    expect(planOf(prefs, 'claude-code', NOW).plan_seen_at).toBe(NOW)
    expect(prefs.preferred).toBe('claude-code')
    expect(prefs.models).toEqual({ 'claude-code': 'opus' })
    // Another tool's windows are its own.
    expect(planOf(prefs, 'codex', NOW)).toEqual({ plan: [], plan_seen_at: null })
  })

  it('an older sighting arriving late does not replace a newer one', async () => {
    await settings.recordPlan(owner, 'claude-code', [win('five_hour', 0.9)], NOW)
    await settings.recordPlan(owner, 'claude-code', [win('five_hour', 0.1)], NOW - 500)
    expect(planOf(await settings.read(owner), 'claude-code', NOW).plan[0]?.used).toBe(0.9)
  })

  it('two runs ending together keep both tools\' windows, a model and preferred', async () => {
    await Promise.all([
      settings.recordPlan(owner, 'claude-code', [win('five_hour', 0.4)], NOW),
      settings.recordPlan(owner, 'codex', [win('weekly', 0.7)], NOW),
      settings.write(owner, { model: { tool: 'codex', model: 'gpt-5' } }),
      settings.write(owner, { preferred: 'codex' }),
      settings.recordPlan(owner, 'claude-code', [win('weekly', 0.1)], NOW),
    ])
    const prefs = await settings.read(owner)
    expect(planOf(prefs, 'claude-code', NOW).plan.map(w => w.window).sort()).toEqual(['five_hour', 'weekly'])
    expect(planOf(prefs, 'codex', NOW).plan).toHaveLength(1)
    expect(prefs.models).toEqual({ codex: 'gpt-5' })
    expect(prefs.preferred).toBe('codex')
  })

  it('returns a window past its reset time without a share used', async () => {
    await settings.recordPlan(owner, 'claude-code', [win('five_hour', 0.95, { status: 'reached', resets_at: NOW - 10 })], NOW - 7200)
    const { plan } = planOf(await settings.read(owner), 'claude-code', NOW)
    expect(plan).toEqual([{ window: 'five_hour', label: '5-hour', used: null, resets_at: NOW - 10, status: 'ok' }])
  })
})
