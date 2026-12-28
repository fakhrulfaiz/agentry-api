/**
 * Delegation against DSH's real subagent service, agent loop and in-process child: only the models are scripted. The
 * other delegation specs use stand-ins for `ctx.subagents`, which kept passing when DSH changed its calls. DSH's built
 * files are loaded by Node itself: its sources read a const enum that this repository's Vite leaves undefined.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { expect, it, onTestFinished, vi } from 'vitest'
import { DelegationLedger } from '../src/delegation/ledger.ts'
import { helperTarget } from '../src/delegation/sources.ts'
import { startChild } from '../src/mount-delegate-tools.ts'

const dsh = (path: string): any => createRequire(import.meta.url)(resolve(process.env['DSH_ROOT']!, path, 'lib/index.js'))

/** Registers a provider with one model that answers with its own name; returns what it was asked. */
function named(ctx: Context, provider: string, model: string): string[] {
  const asked: string[] = []
  const { LlmAdapter } = dsh('packages/llm/llm')
  const adapter = new class extends LlmAdapter {
    async listModels() { return [{ provider, id: model, name: model }] }
    async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
      asked.push(JSON.stringify(options.messages))
      const text = `${options.provider}/${options.model}`
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }()
  ctx.llm.registerAdapter([provider], adapter as never)
  return asked
}

async function engine() {
  const ctx = new (dsh('vendor/cordis').Context)() as Context
  const root = mkdtempSync(join(tmpdir(), 'delegation-engine-'))
  onTestFinished(async () => { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }) })
  const kit = dsh('packages/test-support/agent-loop-testkit')
  await kit.mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(dsh('packages/session/session-persistence-jsonl'), { root })
  await ctx.plugin(dsh('packages/session-query/session-query-sqlite').default, { path: join(root, 'query.db') })
  await ctx.plugin(dsh('packages/core/agent-loop').default, {})
  await ctx.plugin(dsh('packages/subagent/subagent').default)
  await ctx.plugin(dsh('packages/subagent/subagent-spawn-in-process'), { providerName: 'spawn' })
  const one = named(ctx, 'one', 'm1')
  const two = named(ctx, 'two', 'm2')
  const { agent: parent } = await ctx.agents.create({ sessionId: 'parent' as never, agentOptions: { provider: 'one', model: 'm1' } as never, meta: { cwd: root } }) as { agent: Agent }
  return { ctx, parent, one, two }
}

const answer = async (result: Promise<unknown> | undefined): Promise<string> => ((await result) as { output: Array<{ text?: string }> }).output.map(block => block.text ?? '').join('')

it('runs a child on the provider of its own model, not on its parent\'s', async () => {
  const { ctx, parent, one, two } = await engine()
  const exec = { agent: parent, signal: new AbortController().signal }
  const other = await startChild(ctx, { provider: 'spawn', label: 'Other', model: 'm2', delivery: 'caller' }, 'Check the patch', exec)
  expect(await answer(other.result)).toBe('two/m2')
  expect(two[0]).toContain('Check the patch')
  expect(one).toEqual([])

  const same = await startChild(ctx, { provider: 'spawn', label: 'Same', delivery: 'caller' }, 'Look', exec)
  expect(await answer(same.result)).toBe('one/m1')
})

it('starts a helper, sends it a follow-up and sees that end', async () => {
  const { ctx, parent, two } = await engine()
  const exec = { agent: parent, signal: new AbortController().signal } as never
  const ledger = new DelegationLedger()
  const { id } = await helperTarget(ctx, ledger).start({ task: 'First', model: 'm2', exec })
  await vi.waitFor(() => { expect(ledger.get(id)?.state).not.toBe('running') })
  await ledger.get(id)!.continueWith!({ task: 'Second', exec })
  await vi.waitFor(() => { expect(two.some(message => message.includes('Second'))).toBe(true) })
  await vi.waitFor(() => { expect(ledger.get(id)?.state).not.toBe('running') })
})
