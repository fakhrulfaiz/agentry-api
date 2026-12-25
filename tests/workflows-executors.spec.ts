import { describe, expect, it, vi } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { runAgentStep, runLlmStep, type AgentStepDeps } from '../src/workflows/executors.ts'
import type { StepContext } from '../src/workflows/runner.ts'
import type { WorkflowNode } from '../src/workflows/types.ts'

const node = (kind: 'agent' | 'llm', fields: WorkflowNode['fields']): WorkflowNode => ({ id: 'n', kind, at: { x: 0, y: 0 }, fields })

function step(value: WorkflowNode, input = '', controller = new AbortController()): StepContext {
  return { owner: ownerId('alice'), workflow: { id: 'wf_1', title: 'Flow' }, runId: 'wr_1', stepId: 'ws_1', node: value, input, refs: { input, byName: new Map() }, signal: controller.signal, setSession: vi.fn(async () => undefined), setWaiting: vi.fn(async () => undefined) }
}

/** A chat whose events the test emits once the prompt is sent. */
function chat(script: (emit: (type: string, pending?: number) => void) => void, overrides: Partial<AgentStepDeps> = {}) {
  let listener: (event: { type: string; session?: { required_actions: { type: string }[] } }) => void = () => undefined
  const emit = (type: string, pending?: number) => {
    listener({ type, ...(pending === undefined ? {} : { session: { required_actions: Array.from({ length: pending }, () => ({ type: 'approval' })) } }) })
  }
  const deps: AgentStepDeps = {
    createSession: vi.fn(async () => 'sess_1'),
    send: vi.fn(async () => { queueMicrotask(() => { script(emit) }) }),
    cancel: vi.fn(),
    subscribe: (_id, next) => { listener = next; return () => undefined },
    isBusy: () => false,
    finalText: () => 'the answer',
    ...overrides,
  }
  return deps
}

describe('runAgentStep', () => {
  it('starts a chat tagged with the run, sends the prompt with the input, and returns the last answer', async () => {
    const deps = chat((emit) => { emit('agent.session.turn.completed'); })
    const context = step(node('agent', { agentId: 'agent_1', prompt: 'Summarize' }), '--- input from p ---\nnews')
    expect(await runAgentStep(deps, context)).toEqual({ output: 'the answer' })
    expect(deps.createSession).toHaveBeenCalledWith(context.owner, { agent_id: 'agent_1', metadata: { source: 'workflow', title: 'Flow: Agent step', workflow_id: 'wf_1', run_id: 'wr_1', step_id: 'ws_1' } })
    expect(context.setSession).toHaveBeenCalledWith('sess_1')
    expect(deps.send).toHaveBeenCalledWith('sess_1', 'Summarize\n\n--- input from p ---\nnews', [])
  })

  it('reports waiting while an approval is open and only finishes afterwards', async () => {
    const deps = chat((emit) => { emit('agent.session.requires_action', 1); emit('agent.session.turn.completed', 1); emit('agent.session.in_progress', 0); emit('agent.session.idle', 0) })
    const context = step(node('agent', { agentId: 'agent_1', prompt: 'go' }))
    await runAgentStep(deps, context)
    expect(vi.mocked(context.setWaiting).mock.calls.map(call => call[0])).toContain(true)
    expect(vi.mocked(context.setWaiting).mock.lastCall).toEqual([false])
  })

  it('fails when the turn fails, is stopped in the chat, or runs too long', async () => {
    const run = (deps: AgentStepDeps, timeoutMs?: number) => runAgentStep({ ...deps, ...(timeoutMs ? { timeoutMs } : {}) }, step(node('agent', { agentId: 'agent_1', prompt: 'go' })))
    await expect(run(chat((emit) => { emit('agent.session.turn.failed') }))).rejects.toThrow('the chat failed')
    await expect(run(chat((emit) => { emit('agent.session.turn.cancelled') }))).rejects.toThrow('stopped in its chat')
    const slow = chat(() => undefined)
    await expect(run(slow, 10)).rejects.toThrow('took too long')
    expect(slow.cancel).toHaveBeenCalledWith('sess_1')
  })

  it('cancels the turn when the run is cancelled', async () => {
    const controller = new AbortController()
    const deps = chat(() => { controller.abort() })
    await expect(runAgentStep(deps, step(node('agent', { agentId: 'agent_1', prompt: 'go' }), '', controller))).rejects.toThrow('cancelled')
    expect(deps.cancel).toHaveBeenCalledWith('sess_1')
  })
})

describe('runLlmStep', () => {
  const chunks = (...items: unknown[]) => vi.fn(async function* () { yield* items })
  const defaults = () => ({ provider: 'deepseek', model: 'deepseek-flash' })

  it('joins the text of one model call, using the default model unless the node names one', async () => {
    const stream = chunks({ type: 'reasoning-delta', text: 'hm' }, { type: 'text-delta', text: 'Hel' }, { type: 'text-delta', text: 'lo' }, { type: 'finish', reason: { kind: 'stop' } })
    expect(await runLlmStep({ stream, defaults }, step(node('llm', { prompt: 'Greet', system: 'Be brief' }), 'Ann'))).toEqual({ output: 'Hello' })
    expect(stream).toHaveBeenCalledWith(expect.objectContaining({ provider: 'deepseek', model: 'deepseek-flash', system: 'Be brief', messages: [{ role: 'user', content: [{ type: 'text', text: 'Greet\n\nAnn' }] }] }))
  })

  it('records the tokens of the call, also when it then fails', async () => {
    const record = vi.fn(async () => undefined)
    const stream = chunks({ type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40 } }, { type: 'finish', reason: { kind: 'error', failure: { message: 'cut off' } } })
    await expect(runLlmStep({ stream, defaults, record }, step(node('llm', { prompt: 'x', model: 'm2' })))).rejects.toThrow('cut off')
    expect(record).toHaveBeenCalledWith({ provider: 'deepseek', model: 'm2', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40 } })
  })

  it('fails with the model error', async () => {
    const stream = chunks({ type: 'finish', reason: { kind: 'error', failure: { message: 'no credit' } } })
    await expect(runLlmStep({ stream, defaults }, step(node('llm', { prompt: 'x' })))).rejects.toThrow('no credit')
  })

  it('sends a named model to the provider that offers it, not the default one', async () => {
    const stream = chunks({ type: 'text-delta', text: 'ok' }, { type: 'finish', reason: { kind: 'stop' } })
    const provider = vi.fn(async (_model: string, _fallback: string) => 'openrouter')
    await runLlmStep({ stream, defaults, provider }, step(node('llm', { prompt: 'x', model: 'typesafe/jev-1.13' })))
    expect(provider).toHaveBeenCalledWith('typesafe/jev-1.13', 'deepseek')
    expect(stream).toHaveBeenCalledWith(expect.objectContaining({ provider: 'openrouter', model: 'typesafe/jev-1.13' }))
    await runLlmStep({ stream, defaults, provider }, step(node('llm', { prompt: 'x' })))
    expect(provider).toHaveBeenCalledTimes(1)
  })

  describe('modes', () => {
    const replies = (...texts: string[]) => {
      let call = 0
      return vi.fn(async function* (_options: unknown) { yield { type: 'text-delta', text: texts[Math.min(call++, texts.length - 1)] }; yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 } } })
    }
    const decide = (fields: WorkflowNode['fields'] = {}) => node('llm', { prompt: 'Route', mode: 'decide', choices: 'billing: money\nsupport: broken', ...fields })

    it('decide: returns the chosen names as branches', async () => {
      const result = await runLlmStep({ stream: replies('{"choices":["support"]}'), defaults }, step(decide(), 'app crashed'))
      expect(result).toEqual({ output: 'app crashed', branches: ['support'] })
    })

    it('decide: several names when several are allowed', async () => {
      const result = await runLlmStep({ stream: replies('{"choices":["billing","support"]}'), defaults }, step(decide({ multiple: true }), 'invoice and crash'))
      expect(result).toEqual({ output: 'invoice and crash', branches: ['billing', 'support'] })
    })

    it('decide: retries once with the problem stated, then takes else with the raw reply', async () => {
      const stream = replies('maybe billing', 'still unsure')
      const result = await runLlmStep({ stream, defaults }, step(decide(), 'banana'))
      expect(result).toEqual({ output: 'banana', branches: ['else'] })
      expect(stream).toHaveBeenCalledTimes(2)
      const second = stream.mock.calls[1]![0] as { messages: Array<{ content: Array<{ text: string }> }> }
      expect(second.messages[0]!.content[0]!.text).toContain('not valid')
    })

    it('decide: succeeds on the retry', async () => {
      const result = await runLlmStep({ stream: replies('hm', '{"choices":["billing"]}'), defaults }, step(decide(), 'refund please'))
      expect(result).toEqual({ output: 'refund please', branches: ['billing'] })
    })

    it('decide: fails with "add at least one choice" when none are configured', async () => {
      await expect(runLlmStep({ stream: replies('x'), defaults }, step(decide({ choices: '' })))).rejects.toThrow('add at least one choice')
    })

    it('structured: returns the JSON and retries once, then fails with the validation message', async () => {
      const fields = { prompt: 'Read', mode: 'structured', schema: 'total: number' }
      expect(await runLlmStep({ stream: replies('{"total": 3}'), defaults }, step(node('llm', fields)))).toEqual({ output: '{"total":3}' })
      const stream = replies('{"total": "x"}', '{"total": "y"}')
      await expect(runLlmStep({ stream, defaults }, step(node('llm', fields)))).rejects.toThrow('total')
      expect(stream).toHaveBeenCalledTimes(2)
    })

    it('records usage for each call including the retry', async () => {
      const record = vi.fn(async () => undefined)
      await runLlmStep({ stream: replies('hm', '{"choices":["billing"]}'), defaults, record }, step(decide()))
      expect(record).toHaveBeenCalledTimes(2)
    })

    it('decide: a decision model answers through its own endpoint, with the minimum probability', async () => {
      const decideCall = vi.fn(async (_args: unknown) => ({ output: 'billing', branches: ['billing'], usage: { inputTokens: 5, outputTokens: 0 } }))
      const stream = replies('never used')
      const record = vi.fn(async () => undefined)
      const deps = { stream, defaults, record, provider: async () => 'openrouter', kind: async () => 'decision' as const, decide: decideCall }
      const result = await runLlmStep(deps, step(decide({ model: 'typesafe/jev-1.13', multiple: true, minProbability: 0.3 }), 'charged twice'))
      expect(result).toEqual({ output: 'charged twice', branches: ['billing'] })
      expect(stream).not.toHaveBeenCalled()
      expect(decideCall).toHaveBeenCalledWith(expect.objectContaining({ provider: 'openrouter', model: 'typesafe/jev-1.13', multiple: true, minProbability: 0.3, state: 'Route\n\ncharged twice' }))
      expect(record).toHaveBeenCalledTimes(1)
    })

    it('a decision model in a generate step fails with a plain message', async () => {
      const deps = { stream: replies('x'), defaults, kind: async () => 'decision' as const }
      await expect(runLlmStep(deps, step(node('llm', { prompt: 'x', model: 'typesafe/jev-1.13' })))).rejects.toThrow('use it in a Decide step')
    })

    it('generate: unchanged output and no branches', async () => {
      const result = await runLlmStep({ stream: replies('Hi'), defaults }, step(node('llm', { prompt: 'x', mode: 'generate' })))
      expect(result).toEqual({ output: 'Hi' })
    })
  })
})
