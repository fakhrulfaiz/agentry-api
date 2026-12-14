import { describe, expect, it, vi } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { runAppStep } from '../src/workflows/app.ts'
import { validateGraph } from '../src/workflows/graph.ts'
import { WorkflowRunner, type StepContext, type WorkflowRunnerDeps } from '../src/workflows/runner.ts'
import type { Workflow, WorkflowEdge, WorkflowNode, WorkflowNodeKind } from '../src/workflows/types.ts'
import { MemoryStore } from './support/memory-store.ts'

const A = ownerId('alice')
const node = (id: string, kind: WorkflowNodeKind, fields: WorkflowNode['fields'] = {}): WorkflowNode => ({ id, kind, at: { x: 0, y: 0 }, fields })
const edge = (from: string, to: string, branch?: string): WorkflowEdge => ({ id: `${from}-${to}-${branch ?? ''}`, from, to, type: 'text', ...(branch ? { branch } : {}) })

async function setup(nodes: WorkflowNode[], edges: WorkflowEdge[], overrides: Partial<WorkflowRunnerDeps> = {}) {
  const store = new MemoryStore()
  await store.ensureOwner(A)
  const workflow: Workflow = { id: 'wf_1', title: 'Flow', graph: { nodes, edges }, revision: 1, format: 1, created_at: 1, updated_at: 1 }
  await store.workflows.create(A, workflow)
  const echo = vi.fn(async (step: StepContext) => ({ output: `${step.node.id}(${step.input})` }))
  const runner = new WorkflowRunner({ store: () => store, executeAgentStep: echo, executeLlmStep: echo, notify: vi.fn(async () => undefined), ...overrides })
  const start = async () => {
    const { run } = await runner.start(A, workflow, {})
    await runner.whenIdle()
    const steps = await store.workflowSteps.forRun(A, run.id)
    return { run: (await store.workflowRuns.get(A, run.id))!, steps, at: (id: string) => steps.find(s => s.node_id === id)! }
  }
  return { store, runner, workflow, echo, start }
}

const failing = (times: number) => {
  let calls = 0
  return vi.fn(async () => {
    if (++calls <= times) throw new Error('boom')
    return { output: `try ${String(calls)}` }
  })
}

describe('a step that fails', () => {
  it('is tried again as many times as it says', async () => {
    const http = failing(2)
    const { start } = await setup([node('g', 'http', { retries: 2, retrySeconds: 0 })], [], { executeHttpStep: http })
    expect((await start()).at('g')).toMatchObject({ status: 'done', output: 'try 3' })
    expect(http).toHaveBeenCalledTimes(3)
  })

  it('follows its error wire, and the run does not fail', async () => {
    const { start } = await setup(
      [node('g', 'http'), node('ok', 'llm'), node('bad', 'llm')], [edge('g', 'ok'), edge('g', 'bad', 'error')],
      { executeHttpStep: failing(9) },
    )
    const { run, at } = await start()
    expect([run.status, at('ok').status, at('bad').output]).toEqual(['done', 'skipped', 'bad(boom)'])
  })

  it('can carry on, and still fails the run when it has neither', async () => {
    const carried = await setup([node('g', 'http', { onError: 'continue' }), node('l', 'llm')], [edge('g', 'l')], { executeHttpStep: failing(9) })
    expect((await carried.start()).run.status).toBe('done')
    const stopped = await setup([node('g', 'http'), node('l', 'llm')], [edge('g', 'l')], { executeHttpStep: failing(9) })
    expect((await stopped.start()).run).toMatchObject({ status: 'failed', error: 'boom' })
  })

  it('is stopped when it takes longer than its time limit', async () => {
    const hang = (step: StepContext) => new Promise<{ output: string }>((_, reject) => { step.signal.addEventListener('abort', () => reject(new Error('aborted'))) })
    const { start } = await setup([node('g', 'http', { timeoutSeconds: 1 })], [], { executeHttpStep: hang })
    expect((await start()).at('g')).toMatchObject({ status: 'failed', error: 'the step took longer than 1 s' })
  })
})

describe('more steps', () => {
  it('builds an object, keeping numbers and lists as they are', async () => {
    const { start } = await setup([
      node('p', 'prompt', { text: '{"n":3,"tags":["a"],"who":"Ali \\"A\\""}', stepName: 'In' }),
      node('s', 'set', { values: 'count: {{In.n}}\ntags: {{In.tags}}\nname: {{In.who}}\nnote: n is {{In.n}}' }),
    ], [edge('p', 's')])
    expect(JSON.parse((await start()).at('s').output!)).toEqual({ count: 3, tags: ['a'], name: 'Ali "A"', note: 'n is 3' })
  })

  it('runs a step once for each item and collects the results', async () => {
    const { start } = await setup(
      [node('p', 'prompt', { text: '{"items":[{"name":"a"},{"name":"b"}]}', stepName: 'In' }), node('l', 'llm', { each: '{{In.items}}', prompt: '{{index}}:{{item.name}}' })],
      [edge('p', 'l')], { executeLlmStep: async step => ({ output: String(step.node.fields.prompt) }) },
    )
    expect((await start()).at('l').output).toBe('["0:a","1:b"]')
  })

  it('fails a for-each that is not given a list', async () => {
    const { start } = await setup([node('l', 'llm', { each: 'plain', prompt: 'x' })], [])
    expect((await start()).at('l').error).toMatch(/not a list/)
  })

  it('takes the switch case that matches, else the last way', async () => {
    const graph = (text: string) => setup(
      [node('p', 'prompt', { text }), node('s', 'switch', { cases: 'red\nblue' }), node('r', 'llm'), node('b', 'llm'), node('e', 'llm')],
      [edge('p', 's'), edge('s', 'r', 'red'), edge('s', 'b', 'blue'), edge('s', 'e', 'else')],
    )
    const blue = await (await graph(' blue ')).start()
    expect([blue.at('r').status, blue.at('b').status, blue.at('e').status]).toEqual(['skipped', 'done', 'skipped'])
    expect((await (await graph('green')).start()).at('e').status).toBe('done')
  })

  it('waits, then passes its input on', async () => {
    const { start } = await setup([node('p', 'prompt', { text: 'x' }), node('w', 'wait', { seconds: 1 })], [edge('p', 'w')])
    expect((await start()).at('w')).toMatchObject({ status: 'done', output: 'x' })
  })

  it('takes error wires only from steps that can fail', () => {
    const check = (nodes: WorkflowNode[], edges: WorkflowEdge[]) => validateGraph({ nodes, edges }, () => true)
    expect(check([node('p', 'prompt'), node('l', 'llm')], [edge('p', 'l', 'error')])).toMatchObject({ ok: false })
    expect(check([node('g', 'http', { method: 'GET' }), node('l', 'llm')], [edge('g', 'l', 'error')])).toEqual({ ok: true })
    expect(check([node('g', 'wait', { seconds: 0 })], [])).toMatchObject({ ok: false })
    expect(check([node('g', 'http', { method: 'GET', retries: 9 })], [])).toMatchObject({ ok: false })
  })
})

describe('a step run on its own', () => {
  it('uses the last run’s results, or the sample given to it', async () => {
    const { start, runner, store, workflow } = await setup(
      [node('p', 'prompt', { text: 'real', stepName: 'In' }), node('l', 'llm', { prompt: '{{In}}!' })], [edge('p', 'l')],
      { executeLlmStep: async step => ({ output: `${String(step.node.fields.prompt)}|${step.input}` }) },
    )
    await start()
    const solo = async (input?: string) => {
      const step = await runner.runSolo(A, workflow, 'l', input)
      await runner.whenIdle()
      return (await store.workflowSteps.get(A, step!.id))!.output
    }
    expect(await solo()).toBe('real!|real')
    expect(await solo('sample')).toBe('real!|sample')
  })
})

describe('runAppStep', () => {
  const context = (args: string): StepContext => ({
    owner: A, workflow: { id: 'wf', title: 'F' }, runId: 'wr', stepId: 'ws', node: node('a', 'app', { tool: 'GMAIL_SEND_EMAIL', args }), input: '',
    refs: { input: '', byName: new Map([['In', '{"to":"a@example.com","n":2,"text":"say \\"hi\\"\\n\\", \\"cc\\":\\"x"}']]) }, signal: new AbortController().signal, setSession: async () => {}, setWaiting: async () => {},
  })

  it('fills the values inside the JSON, so data cannot add to it', async () => {
    const call = vi.fn(async () => ({ data: { id: 'm1' } }))
    const result = await runAppStep({ call }, context('{"to":"{{In.to}}","max":"{{In.n}}","body":"Note: {{In.text}}"}'))
    expect(call).toHaveBeenCalledWith(A, 'GMAIL_SEND_EMAIL', { to: 'a@example.com', max: 2, body: 'Note: say "hi"\n", "cc":"x' }, expect.anything())
    expect(result.output).toBe('{"id":"m1"}')
  })

  it('says when the arguments are not JSON, and passes on the app’s error', async () => {
    await expect(runAppStep({ call: async () => ({ data: 1 }) }, context('to: me'))).rejects.toThrow(/JSON object/)
    await expect(runAppStep({ call: async () => ({ error: 'not connected' }) }, context('{}'))).rejects.toThrow('not connected')
  })
})

describe('a step that is half filled in', () => {
  it('is saved, so the editor can keep autosaving', () => {
    for (const half of [node('a', 'app', { tool: '' }), node('s', 'set', { values: 'na' }), node('w', 'switch', { cases: '' }), node('x', 'switch', { cases: 'a\na\nelse' })]) {
      expect(validateGraph({ nodes: [half], edges: [] }, () => true)).toEqual({ ok: true })
    }
  })

  it('says what is missing when it runs', async () => {
    const { start } = await setup([node('s', 'set', { values: 'just text' })], [])
    expect((await start()).at('s').error).toMatch(/name: value/)
  })
})

describe('a wait and a restart', () => {
  it('carries on after the API starts again, and passes its input on', async () => {
    let at = 1000
    const { store, runner, workflow } = await setup([node('p', 'prompt', { text: 'x' }), node('w', 'wait', { seconds: 30 }), node('l', 'llm')], [edge('p', 'w'), edge('w', 'l')], { now: () => at })
    const { run } = await runner.start(A, workflow, {})
    // The process that was waiting is gone; a new one finds the step still running, past its time.
    at += 60
    const after = new WorkflowRunner({ store: () => store, executeAgentStep: async () => ({ output: '' }), executeLlmStep: async step => ({ output: `got ${step.input}` }), notify: async () => undefined, now: () => at })
    await after.recover()
    await after.whenIdle()
    expect((await store.workflowRuns.get(A, run.id))!.status).toBe('done')
    expect((await store.workflowSteps.forRun(A, run.id)).find(s => s.node_id === 'l')!.output).toBe('got x')
    await runner.cancel(A, run.id)
  })
})

describe('a step run on its own after other steps were tested', () => {
  it('uses the results it is given over the last run’s', async () => {
    const { start, runner, store, workflow } = await setup(
      [node('p', 'prompt', { text: 'x', stepName: 'In' }), node('a', 'llm', { stepName: 'A' }), node('b', 'llm', { prompt: '{{A.n}}' })],
      [edge('p', 'a'), edge('a', 'b')], { executeLlmStep: async step => ({ output: `${String(step.node.fields.prompt ?? '')}|${step.input}` }) },
    )
    await start()
    const step = await runner.runSolo(A, workflow, 'b', undefined, { a: '{"n":7}' })
    await runner.whenIdle()
    expect((await store.workflowSteps.get(A, step!.id))!.output).toBe('7|{"n":7}')
  })
})
