/**
 * The two step kinds that call a model (spec §7.2, §7.3). An `agent` step is a new chat with the
 * saved agent, followed through its events as a Kanban card's chat is; an `llm` step is one model
 * call that leaves no Session log, so the step row is its only record.
 */

import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { OwnerId } from '../auth/authenticator.ts'
import { decisionChoices, nodeMode, schemaFields, type Choice } from './graph.ts'
import { filesIn, type WorkflowFile } from './files.ts'
import { decisionInstruction, parseDecision, parseStructured, structuredInstruction } from './model-reply.ts'
import { parsed } from './refs.ts'
import type { StepContext } from './runner.ts'

export const DEFAULT_STEP_TIMEOUT_MS = 1_800_000

type ChatEvent = { type: string; session?: { required_actions?: { type?: string }[] } }

export interface AgentStepDeps {
  /** @returns the id of a new idle chat. */
  createSession(owner: OwnerId, params: { agent_id: string; metadata: Record<string, string> }): Promise<string>
  /** Brings the chat's agent to life and sends the text, with the files, as its first message. */
  send(sessionId: string, text: string, files: readonly WorkflowFile[]): Promise<void>
  cancel(sessionId: string): void
  subscribe(sessionId: string, listener: (event: ChatEvent) => void): () => void
  /** Whether work the chat handed to someone else is still running. */
  isBusy(sessionId: string): boolean
  /** The chat's last assistant message. */
  finalText(sessionId: string): string
  timeoutMs?: number
}

export async function runAgentStep(deps: AgentStepDeps, step: StepContext): Promise<{ output: string }> {
  const prompt = [String(step.node.fields.prompt ?? step.node.fields.instructions ?? ''), step.input].filter(Boolean).join('\n\n')
  if (prompt === '') throw new Error('nothing to send: write a prompt or wire a step into this one')
  // For each item, only the item's own file; otherwise what the wires carry.
  const files = filesIn(parsed(step.refs.byName.get('item') ?? step.refs.input))
  const sessionId = await deps.createSession(step.owner, {
    agent_id: String(step.node.fields.agentId),
    // Titled, or the owner's chat list shows one more "New chat" per run.
    metadata: { source: 'workflow', title: `${step.workflow.title}: ${String(step.node.fields.stepName ?? 'Agent step')}`.slice(0, 100), workflow_id: step.workflow.id, ...(step.runId === null ? {} : { run_id: step.runId }), step_id: step.stepId },
  })
  await step.setSession(sessionId)
  step.signal.throwIfAborted()

  let fail!: (error: Error) => void
  let finish!: () => void
  const ended = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject })
  // Observed below; without this a failure before the await would be unhandled.
  ended.catch(() => undefined)

  let timer: NodeJS.Timeout
  const arm = () => setTimeout(() => {
    deps.cancel(sessionId)
    fail(new Error('the step took too long'))
  }, deps.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS)
  timer = arm()
  let pending = 0
  const unsubscribe = deps.subscribe(sessionId, (event) => {
    if (event.session !== undefined) {
      const waited = pending > 0
      pending = (event.session.required_actions ?? []).filter(action => action.type === 'approval').length
      // Waiting for the owner is not running: no limit while it waits, a new one after.
      if (pending > 0) clearTimeout(timer)
      else if (waited) timer = arm()
      if (waited !== pending > 0) void step.setWaiting(pending > 0)
    }
    if (event.type === 'agent.session.turn.failed' || event.type === 'agent.session.failed') fail(new Error('the chat failed; open it to see why'))
    else if (event.type === 'agent.session.turn.cancelled') fail(new Error('stopped in its chat'))
    else if ((event.type === 'agent.session.idle' || event.type === 'agent.session.turn.completed') && pending === 0 && !deps.isBusy(sessionId)) finish()
  })
  const abort = () => {
    deps.cancel(sessionId)
    fail(new Error('cancelled'))
  }
  step.signal.addEventListener('abort', abort, { once: true })
  try {
    await deps.send(sessionId, prompt, files)
    await ended
    return { output: deps.finalText(sessionId) }
  } finally {
    clearTimeout(timer)
    step.signal.removeEventListener('abort', abort)
    unsubscribe()
  }
}

export interface LlmStepDeps {
  stream(options: {
    provider: string
    model: string
    system?: string
    messages: Array<{ role: 'user'; content: Array<{ type: 'text'; text: string }> }>
    signal: AbortSignal
  }): AsyncIterable<unknown>
  /** The route used when the node names none. */
  defaults(): { provider: string; model: string }
  /** The provider that offers `model` (chats look it up the same way); `fallback` when none is known. */
  provider?(model: string, fallback: string): Promise<string>
  /** What a model is for; chat when unknown. */
  kind?(model: string): Promise<'chat' | 'decision' | 'embedding'>
  /** Asks a decision model which choices fit (its own endpoint, not chat). */
  decide?(args: { provider: string; model: string; state: string; instructions: string; choices: Choice[]; multiple: boolean; minProbability: number; signal: AbortSignal }): Promise<{ output: string; branches: string[]; usage?: { inputTokens: number; outputTokens: number } }>
  /** Writes the call's tokens to the owner's spending ledger. */
  record?(call: { provider: string; model: string; usage: TokenUsage }): Promise<unknown>
  timeoutMs?: number
}

export async function runLlmStep(deps: LlmStepDeps, step: StepContext): Promise<{ output: string; branches?: string[] }> {
  const { fields } = step.node
  const text = [String(fields.prompt ?? ''), step.input].filter(Boolean).join('\n\n')
  if (text === '') throw new Error('nothing to send: write a prompt or wire a step into this one')
  const mode = nodeMode(step.node)
  const choices = decisionChoices(step.node)
  const schema = schemaFields(step.node)
  if (mode === 'decide' && choices.length === 0) throw new Error('add at least one choice to decide between')
  if (mode === 'structured' && schema.length === 0) throw new Error('add at least one field to return')
  const fallback = deps.defaults()
  const signal = AbortSignal.any([step.signal, AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS)])
  const named = String(fields.model ?? '')
  const provider = String(fields.provider ?? '') || (named !== '' && deps.provider !== undefined ? await deps.provider(named, fallback.provider) : fallback.provider)
  const route = { provider, model: named || fallback.model }
  const kind = named === '' ? 'chat' : (await deps.kind?.(named)) ?? 'chat'
  if (kind !== 'chat') {
    if (kind === 'decision' && mode === 'decide' && deps.decide !== undefined) {
      const minimum = typeof fields.minProbability === 'number' ? fields.minProbability : 0.5
      const result = await deps.decide({ provider, model: named, state: text, instructions: String(fields.system ?? ''), choices, multiple: fields.multiple === true, minProbability: minimum, signal })
      if (result.usage !== undefined) await deps.record?.({ ...route, usage: { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, cacheReadTokens: 0 } as TokenUsage })
      return { output: step.refs.input, branches: result.branches }
    }
    throw new Error(kind === 'decision' ? `${named} is a decision model; use it in a Decide step` : `${named} is a ${kind} model and cannot be used in a model step`)
  }
  const instruction = mode === 'decide' ? decisionInstruction(choices, fields.multiple === true) : mode === 'structured' ? structuredInstruction(schema) : ''
  const system = [String(fields.system ?? ''), instruction].filter(Boolean).join('\n\n')

  /** One model call; its tokens are recorded however it ends, since they are spent either way. */
  async function call(message: string): Promise<string> {
    let output = ''
    let usage: TokenUsage | undefined
    const chunks = deps.stream({ ...route, ...(system === '' ? {} : { system }), messages: [{ role: 'user', content: [{ type: 'text', text: message }] }], signal })
    try {
      for await (const chunk of chunks) {
        const { type, text: delta, reason } = chunk as { type?: string; text?: string; reason?: { kind?: string; failure?: { message?: string } } }
        if (type === 'text-delta') output += delta ?? ''
        if (type === 'usage') usage = (chunk as { usage: TokenUsage }).usage
        if (type === 'finish' && (reason?.kind === 'error' || reason?.kind === 'aborted')) throw new Error(reason.failure?.message ?? `the model call ${reason.kind === 'error' ? 'failed' : 'was stopped'}`)
        signal.throwIfAborted()
      }
    } finally {
      if (usage !== undefined) await deps.record?.({ ...route, usage })
    }
    return output
  }

  const first = await call(text)
  if (mode === 'generate') return { output: first }
  const read = (reply: string) => mode === 'decide' ? parseDecision(reply, choices, fields.multiple === true) : parseStructured(reply, schema)
  let reply = first
  let reading = read(reply)
  if (!reading.ok) {
    reply = await call(`${text}\n\nYour last reply was not valid: ${reading.problem}. Reply again.`)
    reading = read(reply)
  }
  if (reading.ok) {
    if ('names' in reading) return { output: step.refs.input, branches: reading.names }
    return { output: JSON.stringify(reading.json) }
  }
  if (mode === 'decide') return { output: step.refs.input, branches: ['else'] }
  throw new Error(reading.problem)
}
