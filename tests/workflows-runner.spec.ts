import { describe, expect, it, vi } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { evalCondition } from '../src/workflows/conditions.ts'
import { WorkflowRunner, type StepContext, type WorkflowRunnerDeps } from '../src/workflows/runner.ts'
import type { Workflow, WorkflowEdge, WorkflowNode, WorkflowNodeKind } from '../src/workflows/types.ts'
import { MemoryStore } from './support/memory-store.ts'

const A = ownerId('alice')
const node = (id: string, kind: WorkflowNodeKind, fields: WorkflowNode['fields'] = {}): WorkflowNode => ({ id, kind, at: { x: 0, y: 0 }, fields })
const edge = (from: string, to: string, branch?: string): WorkflowEdge => ({ id: `${from}-${to}`, from, to, type: 'text', ...(branch ? { branch } : {}) })

async function setup(nodes: WorkflowNode[], edges: WorkflowEdge[], overrides: Partial<WorkflowRunnerDeps> = {}) {
  const store = new MemoryStore()
  await store.ensureOwner(A)
  const workflow: Workflow = { id: 'wf_1', title: 'Flow', graph: { nodes, edges }, revision: 1, format: 1, created_at: 1, updated_at: 1 }
  await store.workflows.create(A, workflow)
  const llm = vi.fn(async (step: StepContext) => ({ output: `${step.node.id}(${step.input})` }))
  const notify = vi.fn(async () => undefined)
  const runner = new WorkflowRunner({ store: () => store, executeAgentStep: llm, executeLlmStep: llm, notify, ...overrides })
  const start = async (extra: Parameters<WorkflowRunner['start']>[2] = {}) => {
    const { run } = await runner.start(A, workflow, extra)
    await runner.whenIdle()
    return run.id
  }
  const state = async (runId: string) => {
    const run = (await store.workflowRuns.get(A, runId))!
    const steps = await store.workflowSteps.forRun(A, runId)
    return { run, steps, byNode: Object.fromEntries(steps.map(step => [step.node_id, step.status])) }
  }
  return { store, runner, workflow, llm, notify, start, state }
}

describe('evalCondition', () => {
  it.each<[string, string, string, 'yes' | 'no']>([
    ['equals', 'ok', ' ok ', 'yes'], ['equals', 'ok', 'okay', 'no'],
    ['contains', 'err', 'an error', 'yes'], ['contains', 'err', 'fine', 'no'],
    ['empty', '', '  ', 'yes'], ['empty', '', 'x', 'no'],
    ['not_empty', '', 'x', 'yes'], ['not_empty', '', '', 'no'],
    ['length_gt', '3', 'abcd', 'yes'], ['length_gt', '3', 'abc', 'no'],
  ])('%s %j on %j is %s', (operator, value, input, expected) => {
    expect(evalCondition(operator, value, input)).toBe(expected)
  })
})

describe('WorkflowRunner', () => {
  const diamond = [node('p', 'prompt', { text: 'an error' }), node('c', 'condition', { operator: 'contains', value: 'error' }), node('yes', 'llm'), node('no', 'llm'), node('after_no', 'llm'), node('join', 'llm'), node('o', 'output', { target: 'notify' })]
  const diamondEdges = [edge('p', 'c'), edge('c', 'yes', 'yes'), edge('c', 'no', 'no'), edge('no', 'after_no'), edge('yes', 'join'), edge('after_no', 'join'), edge('join', 'o')]

  it('takes one branch, skips the other all the way, and still runs the join', async () => {
    const { start, state, notify } = await setup(diamond, diamondEdges)
    const { run, byNode } = await state(await start())
    expect(byNode).toEqual({ p: 'done', c: 'done', yes: 'done', no: 'skipped', after_no: 'skipped', join: 'done', o: 'done' })
    expect(run).toMatchObject({ status: 'done', number: 1, error: null })
    expect(notify).toHaveBeenCalledWith(A, expect.objectContaining({ title: 'Flow', detail: 'join(yes(an error))' }))
  })

  it('pauses at an approval until it is decided, and only the first decision counts', async () => {
    const { start, state, runner, llm } = await setup([node('p', 'prompt', { text: 'draft' }), node('ok', 'approval'), node('l', 'llm')], [edge('p', 'ok'), edge('ok', 'l')])
    const runId = await start()
    const paused = await state(runId)
    expect(paused.run.status).toBe('approval')
    expect(llm).not.toHaveBeenCalled()
    const step = paused.steps.find(s => s.node_id === 'ok')!
    const decisions = await Promise.all([runner.decide(A, step.id, true), runner.decide(A, step.id, false)])
    await runner.whenIdle()
    expect(decisions.filter(Boolean)).toHaveLength(1)
    expect((await state(runId)).run.status).toBe(decisions[0] ? 'done' : 'failed')
  })

  it('a declined approval fails the run and runs nothing after it', async () => {
    const { start, state, runner, llm } = await setup([node('ok', 'approval'), node('l', 'llm')], [edge('ok', 'l')])
    const runId = await start()
    await runner.decide(A, (await state(runId)).steps[0]!.id, false)
    await runner.whenIdle()
    expect((await state(runId)).run).toMatchObject({ status: 'failed', error: 'declined by owner' })
    expect(llm).not.toHaveBeenCalled()
  })

  it('retries a failed step once and then continues downstream', async () => {
    let calls = 0
    const flaky = async (step: StepContext) => {
      if (step.node.id === 'l' && ++calls === 1) throw new Error('model down')
      return { output: 'ok' }
    }
    const { start, state, runner } = await setup([node('l', 'llm'), node('m', 'llm')], [edge('l', 'm')], { executeLlmStep: flaky })
    const runId = await start()
    const failed = await state(runId)
    expect(failed.run).toMatchObject({ status: 'failed', error: 'model down' })
    expect(failed.byNode).toEqual({ l: 'failed' })
    const [step] = failed.steps
    const both = await Promise.all([runner.retry(A, runId, step!.id), runner.retry(A, runId, step!.id)])
    await runner.whenIdle()
    expect(both.filter(Boolean)).toHaveLength(1)
    const after = await state(runId)
    expect(after.run.status).toBe('done')
    expect(after.steps.map(s => [s.node_id, s.attempt, s.status])).toEqual([['l', 1, 'failed'], ['l', 2, 'done'], ['m', 1, 'done']])
  })

  it('cancel stops the step in flight, skips the rest, and ignores its late answer', async () => {
    let release!: () => void
    let signal: AbortSignal | undefined
    const slow = (step: StepContext) => new Promise<{ output: string }>((resolve) => { signal = step.signal; release = () => { resolve({ output: 'late' }) } })
    const { runner, workflow, state } = await setup([node('l', 'llm'), node('m', 'llm')], [edge('l', 'm')], { executeLlmStep: slow })
    const { run } = await runner.start(A, workflow, {})
    await vi.waitFor(() => { expect(signal).toBeDefined() })
    await runner.cancel(A, run.id)
    expect(signal!.aborted).toBe(true)
    release()
    await runner.whenIdle()
    const after = await state(run.id)
    expect(after.run.status).toBe('stopped')
    expect(after.byNode).toEqual({ l: 'stopped', m: 'skipped' })
    expect(after.steps[0]!.output).toBeNull()
  })

  it('runs at most the configured number of steps at once, and stops at the step cap', async () => {
    let running = 0
    let most = 0
    const count = async () => {
      most = Math.max(most, ++running)
      await new Promise(resolve => setTimeout(resolve, 5))
      running--
      return { output: '' }
    }
    const wide = [node('a', 'llm'), node('b', 'llm'), node('c', 'llm')]
    const limited = await setup(wide, [], { executeLlmStep: count, maxConcurrentSteps: 2 })
    expect((await limited.state(await limited.start())).run.status).toBe('done')
    expect(most).toBe(2)
    const capped = await setup(wide, [], { maxStepsPerRun: 2 })
    expect((await capped.state(await capped.start())).run).toMatchObject({ status: 'failed', error: 'step limit reached (2)' })
  })

  it('runs the whole graph when its only trigger is not wired to it', async () => {
    const { start, state } = await setup([node('t', 'trigger', { triggerType: 'manual' }), node('p', 'prompt', { text: 'x' }), node('a', 'llm')], [edge('p', 'a')])
    expect((await state(await start())).byNode).toEqual({ t: 'done', p: 'done', a: 'done' })
  })

  it('a run started by one trigger leaves the other trigger alone', async () => {
    const { start, state } = await setup(
      [node('t1', 'trigger'), node('t2', 'trigger'), node('p', 'prompt', { text: 'x' }), node('a', 'llm'), node('b', 'llm')],
      [edge('t1', 'a'), edge('p', 'a'), edge('t2', 'b')],
    )
    expect((await state(await start({ triggerNodeId: 't1' }))).byNode).toEqual({ t1: 'done', p: 'done', a: 'done' })
    expect((await state(await start({ fromNodeId: 'a' }))).byNode).toEqual({ a: 'done' })
  })
})

describe('references, code and http steps', () => {
  it('fills earlier steps into a prompt and does not append an input it already used', async () => {
    const seen: Array<[string, string]> = []
    const { start } = await setup(
      [node('p', 'prompt', { text: 'world', stepName: 'Name' }), node('l', 'llm', { prompt: 'hello {{input}} and {{Name}}' })],
      [edge('p', 'l')],
      { executeLlmStep: async (step) => { seen.push([String(step.node.fields.prompt), step.input]); return { output: '' } } },
    )
    await start()
    expect(seen).toEqual([['hello world and world', '']])
  })

  it('gives code and http steps their raw fields, the input and the finished steps', async () => {
    const run = vi.fn(async (step: StepContext) => ({ output: `${String(step.node.fields.code ?? step.node.fields.url)}|${step.input}|${[...step.refs.byName.keys()].join()}` }))
    const { start, state } = await setup(
      [node('p', 'prompt', { text: 'in', stepName: 'Start' }), node('k', 'code', { code: '{{Start}}' }), node('g', 'http', { url: 'u{{Start}}' })],
      [edge('p', 'k'), edge('k', 'g')], { executeCodeStep: run, executeHttpStep: run },
    )
    const { steps } = await state(await start())
    expect(steps.find(s => s.node_id === 'k')!.output).toBe('{{Start}}|in|Start')
    expect(steps.find(s => s.node_id === 'g')!.output).toBe('u{{Start}}|{{Start}}|in|Start|Start,k')
  })

  it('tests a JSON field in a condition', async () => {
    const { start, state } = await setup(
      [node('p', 'prompt', { text: '{"n":5}' }), node('c', 'condition', { operator: 'greater_than', value: '3', path: 'n' }), node('l', 'llm')],
      [edge('p', 'c'), edge('c', 'l', 'yes')],
    )
    expect((await state(await start())).byNode.l).toBe('done')
  })

  it('starts the workflows that follow one, and stops a loop of two', async () => {
    const { store, runner, start, notify } = await setup(
      [node('p', 'prompt', { text: 'result' }), node('t', 'trigger', { triggerType: 'workflow', workflowId: 'wf_2', on: 'any' }), node('o', 'output', { target: 'notify' })],
      [edge('p', 'o')],
    )
    await store.workflows.create(A, { id: 'wf_2', title: 'After', revision: 1, format: 1, created_at: 1, updated_at: 1, graph: { nodes: [node('t', 'trigger', { triggerType: 'workflow', workflowId: 'wf_1', on: 'done' }), node('o', 'output', { target: 'notify' })], edges: [edge('t', 'o')] } })
    await start()
    await runner.whenIdle()
    const after = await store.workflowRuns.list(A, 'wf_2', { limit: 50 })
    expect(after.length).toBeGreaterThan(0)
    expect(after.length + (await store.workflowRuns.list(A, 'wf_1', { limit: 50 })).length).toBeLessThanOrEqual(6)
    expect(notify).toHaveBeenCalledWith(A, expect.objectContaining({ title: 'After', detail: 'result' }))
  })
})

describe('a step that takes several branches', () => {
  const nodes = [node('p', 'prompt', { text: 'x' }), node('r', 'llm', { mode: 'decide', choices: 'a\nb\nc' }), node('a', 'llm'), node('b', 'llm'), node('c', 'llm'), node('e', 'llm')]
  const edges = [edge('p', 'r'), edge('r', 'a', 'a'), edge('r', 'b', 'b'), edge('r', 'c', 'c'), edge('r', 'e', 'else')]
  const deciding = (branches: string[]) => vi.fn(async (step: StepContext) => ({ output: step.node.id, ...(step.node.id === 'r' ? { branches } : {}) }))

  it('a decide step with two choices runs both followers and skips the others', async () => {
    const { start, state } = await setup(nodes, edges, { executeLlmStep: deciding(['a', 'c']) })
    const { steps, byNode } = await state(await start())
    expect(byNode).toMatchObject({ r: 'done', a: 'done', b: 'skipped', c: 'done', e: 'skipped' })
    expect(steps.find(step => step.node_id === 'r')).toMatchObject({ branches: ['a', 'c'], branch: 'a' })
  })

  it('a decide step that took else runs only the else follower', async () => {
    const { start, state } = await setup(nodes, edges, { executeLlmStep: deciding(['else']) })
    expect((await state(await start())).byNode).toMatchObject({ a: 'skipped', b: 'skipped', c: 'skipped', e: 'done' })
  })

  it('an old step record with only branch still takes its edge', async () => {
    const { start, state, store } = await setup([node('p', 'prompt', { text: 'x' }), node('c', 'condition', { operator: 'contains', value: 'x' }), node('y', 'llm'), node('n', 'llm')], [edge('p', 'c'), edge('c', 'y', 'yes'), edge('c', 'n', 'no')])
    const { byNode, steps } = await state(await start())
    expect(byNode).toMatchObject({ y: 'done', n: 'skipped' })
    expect(steps.find(step => step.node_id === 'c')?.branches).toBeUndefined()
    expect(store).toBeDefined()
  })
})
