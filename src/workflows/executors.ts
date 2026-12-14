/**
 * The two step kinds that call a model (spec §7.2, §7.3). An `agent` step is a new chat with the
 * saved agent, followed through its events as a Kanban card's chat is; an `llm` step is one model
 * call that leaves no Session log, so the step row is its only record.
 */

import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { OwnerId } from '../auth/authenticator.ts'
import type { StepContext } from './runner.ts'

export const DEFAULT_STEP_TIMEOUT_MS = 1_800_000

type ChatEvent = { type: string; session?: { required_actions?: { type?: string }[] } }

export interface AgentStepDeps {
  /** @returns the id of a new idle chat. */
  createSession(owner: OwnerId, params: { agent_id: string; metadata: Record<string, string> }): Promise<string>
  /** Brings the chat's agent to life and sends the text as its first message. */
  send(sessionId: string, text: string): Promise<void>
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
    await deps.send(sessionId, prompt)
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
  /** Writes the call's tokens to the owner's spending ledger. */
  record?(call: { provider: string; model: string; usage: TokenUsage }): Promise<unknown>
  timeoutMs?: number
}

export async function runLlmStep(deps: LlmStepDeps, step: StepContext): Promise<{ output: string }> {
  const { fields } = step.node
  const text = [String(fields.prompt ?? ''), step.input].filter(Boolean).join('\n\n')
  if (text === '') throw new Error('nothing to send: write a prompt or wire a step into this one')
  const fallback = deps.defaults()
  const signal = AbortSignal.any([step.signal, AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS)])
  const route = { provider: String(fields.provider ?? '') || fallback.provider, model: String(fields.model ?? '') || fallback.model }
  let output = ''
  let usage: TokenUsage | undefined
  const chunks = deps.stream({
    ...route,
    ...(fields.system ? { system: String(fields.system) } : {}),
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    signal,
  })
  // Recorded however the call ends: the tokens are spent either way.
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
  return { output }
}
